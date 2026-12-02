import { matchFilters, validateEvent, verifySignature } from "nostr-tools";

export const LIVE_SUB_ID = "live";
export const DEFAULT_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000, 60000];

const OPEN = 1;

/**
 * リレーへの接続と購読を見張るクラス。
 *
 * - 接続が開いてから REQ を送る（nostr-tools 1.x の relayInit は、接続が 1 秒以内に
 *   開かないと REQ を黙って捨てるので使わない）。
 * - 購読の REQ に対する EOSE が来なければ張り直す。
 * - EOSE のあと、イベントが idleTimeoutMs 来なければ張り直す。
 * - 切断・エラー・タイムアウトでは指数バックオフで再接続する。
 * - 再接続のたびに getSince() が返す時刻から現在までを取り直す（ページング付き）。
 */
export class RelayWatcher {
  #url;
  #filters;
  #kinds;
  #onEvent;
  #onCaughtUp;
  #onGiveUp;
  #getSince;
  #logger;
  #WebSocket;
  #verify;
  #random;
  #now;
  #connectTimeoutMs;
  #eoseTimeoutMs;
  #idleTimeoutMs;
  #backoffMs;
  #maxFailures;
  #backfillLimit;
  #maxBackfillPages;

  #ws = null;
  #generation = 0;
  #failures = 0;
  #timers = new Map();
  #stopped = true;
  #liveEose = false;
  #caughtUp = false;
  #backfill = null;
  #seen = new RecentIds(20000);

  constructor({
    url,
    filters,
    onEvent,
    onCaughtUp = () => {},
    onGiveUp = () => {},
    getSince = async () => null,
    logger = console,
    WebSocketImpl = globalThis.WebSocket,
    verify = (ev) => validateEvent(ev) && verifySignature(ev),
    random = Math.random,
    now = Date.now,
    connectTimeoutMs = 10_000,
    eoseTimeoutMs = 15_000,
    idleTimeoutMs = 300_000,
    backoffMs = DEFAULT_BACKOFF_MS,
    maxFailures = Infinity,
    backfillLimit = 500,
    maxBackfillPages = 20,
  }) {
    this.#url = url;
    this.#filters = filters;
    this.#kinds = [...new Set(filters.flatMap((f) => f.kinds ?? []))];
    this.#onEvent = onEvent;
    this.#onCaughtUp = onCaughtUp;
    this.#onGiveUp = onGiveUp;
    this.#getSince = getSince;
    this.#logger = logger;
    this.#WebSocket = WebSocketImpl;
    this.#verify = verify;
    this.#random = random;
    this.#now = now;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#eoseTimeoutMs = eoseTimeoutMs;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#backoffMs = backoffMs;
    this.#maxFailures = maxFailures;
    this.#backfillLimit = backfillLimit;
    this.#maxBackfillPages = maxBackfillPages;
  }

  get status() {
    return {
      connected: this.#ws?.readyState === OPEN,
      subscribed: this.#liveEose,
      caughtUp: this.#caughtUp,
      failures: this.#failures,
    };
  }

  start() {
    this.#stopped = false;
    this.#connect();
  }

  stop() {
    this.#stopped = true;
    this.#teardown();
  }

  #nowSec() {
    return Math.floor(this.#now() / 1000);
  }

  #connect() {
    const gen = ++this.#generation;
    this.#liveEose = false;
    this.#caughtUp = false;
    this.#backfill = null;

    let ws;
    try {
      ws = new this.#WebSocket(this.#url);
    } catch (err) {
      this.#fail(gen, `connect error: ${err?.message ?? err}`);
      return;
    }
    this.#ws = ws;
    this.#setTimer("connect", this.#connectTimeoutMs, () =>
      this.#fail(gen, "connect timeout"),
    );

    ws.onopen = () => {
      if (gen !== this.#generation) return;
      this.#clearTimer("connect");
      this.#onOpen(gen).catch((err) =>
        this.#fail(gen, `subscribe error: ${err?.message ?? err}`),
      );
    };
    ws.onmessage = (msg) => {
      if (gen !== this.#generation) return;
      this.#onMessage(gen, msg.data);
    };
    ws.onerror = () => {
      if (gen !== this.#generation) return;
      this.#fail(gen, "socket error");
    };
    ws.onclose = () => {
      if (gen !== this.#generation) return;
      this.#fail(gen, "socket closed");
    };
  }

  async #onOpen(gen) {
    const liveSince = this.#nowSec();
    this.#send([
      "REQ",
      LIVE_SUB_ID,
      ...this.#filters.map((f) => ({ ...f, since: liveSince })),
    ]);
    this.#setTimer("eose", this.#eoseTimeoutMs, () =>
      this.#fail(gen, "no EOSE for live subscription"),
    );

    const since = await this.#getSince(liveSince);
    if (gen !== this.#generation) return;
    if (since == null || since >= liveSince) {
      this.#markCaughtUp(liveSince);
      return;
    }
    this.#backfill = {
      since,
      until: liveSince,
      liveSince,
      page: 0,
      count: 0,
      total: 0,
      oldest: Infinity,
      subId: null,
    };
    this.#logger.log(
      `[relay] backfill since=${since} until=${liveSince} (${liveSince - since}s)`,
    );
    this.#requestBackfillPage(gen);
  }

  #requestBackfillPage(gen) {
    const b = this.#backfill;
    b.page += 1;
    b.count = 0;
    b.oldest = Infinity;
    b.subId = `backfill-${b.page}`;
    this.#send([
      "REQ",
      b.subId,
      {
        kinds: this.#kinds,
        since: b.since,
        until: b.until,
        limit: this.#backfillLimit,
      },
    ]);
    this.#setTimer("backfill", this.#eoseTimeoutMs, () =>
      this.#fail(gen, "no EOSE for backfill"),
    );
  }

  #onBackfillEose(gen) {
    const b = this.#backfill;
    this.#clearTimer("backfill");
    this.#send(["CLOSE", b.subId]);

    if (b.count >= this.#backfillLimit) {
      if (b.page >= this.#maxBackfillPages) {
        this.#logger.warn(
          `[relay] backfill truncated after ${b.page} pages (until=${b.until})`,
        );
      } else {
        // until は境界を含むので、同じ秒のイベントは重複排除に任せる。
        // 1 ページ全部が同じ秒だったときだけ 1 秒進めて無限ループを避ける。
        const nextUntil = b.oldest < b.until ? b.oldest : b.until - 1;
        if (nextUntil >= b.since) {
          b.until = nextUntil;
          this.#requestBackfillPage(gen);
          return;
        }
      }
    }
    this.#logger.log(`[relay] backfill done pages=${b.page} events=${b.total}`);
    const liveSince = b.liveSince;
    this.#backfill = null;
    this.#markCaughtUp(liveSince);
  }

  #markCaughtUp(sec) {
    this.#caughtUp = true;
    try {
      this.#onCaughtUp(sec);
    } catch (err) {
      this.#logger.error(`[relay] onCaughtUp failed: ${err?.message ?? err}`);
    }
  }

  #onMessage(gen, raw) {
    let data;
    try {
      data = JSON.parse(typeof raw === "string" ? raw : raw.toString());
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;

    switch (data[0]) {
      case "EVENT":
        this.#onEventMessage(data[1], data[2]);
        return;
      case "EOSE":
        if (data[1] === LIVE_SUB_ID) {
          this.#clearTimer("eose");
          if (!this.#liveEose) {
            this.#liveEose = true;
            this.#failures = 0;
            this.#logger.log("[relay] subscribed");
          }
          this.#resetIdle(gen);
        } else if (this.#backfill && data[1] === this.#backfill.subId) {
          this.#onBackfillEose(gen);
        }
        return;
      case "CLOSED":
        if (
          data[1] === LIVE_SUB_ID ||
          (this.#backfill && data[1] === this.#backfill.subId)
        ) {
          this.#fail(gen, `subscription closed by relay: ${data[2] ?? ""}`);
        }
        return;
      case "NOTICE":
        this.#logger.log(`[relay] notice: ${data[1]}`);
        return;
      default:
        return;
    }
  }

  #onEventMessage(subId, ev) {
    let source;
    if (subId === LIVE_SUB_ID) {
      source = "live";
      if (this.#liveEose) this.#resetIdle(this.#generation);
    } else if (this.#backfill && subId === this.#backfill.subId) {
      source = "backfill";
    } else {
      return;
    }

    if (!ev || typeof ev !== "object" || !this.#verify(ev)) return;

    if (source === "backfill") {
      const b = this.#backfill;
      b.count += 1;
      b.total += 1;
      if (ev.created_at < b.oldest) b.oldest = ev.created_at;
      if (!this.#kinds.includes(ev.kind)) return;
    } else if (!matchFilters(this.#filters, ev)) {
      return;
    }

    if (this.#seen.has(ev.id)) return;
    this.#seen.add(ev.id);

    const meta = { source, caughtUp: this.#caughtUp };
    Promise.resolve()
      .then(() => this.#onEvent(ev, meta))
      .catch((err) =>
        this.#logger.error(
          `[relay] handler failed id=${ev.id}: ${err?.message ?? err}`,
        ),
      );
  }

  #resetIdle(gen) {
    this.#setTimer("idle", this.#idleTimeoutMs, () =>
      this.#fail(gen, `no events for ${this.#idleTimeoutMs / 1000}s`),
    );
  }

  #send(msg) {
    if (this.#ws?.readyState !== OPEN) {
      throw new Error("socket is not open");
    }
    this.#ws.send(JSON.stringify(msg));
  }

  #fail(gen, reason) {
    if (gen !== this.#generation || this.#stopped) return;
    this.#teardown();
    this.#failures += 1;
    if (this.#failures >= this.#maxFailures) {
      this.#logger.error(
        `[relay] giving up after ${this.#failures} failures: ${reason}`,
      );
      this.#onGiveUp(reason);
      return;
    }
    const base =
      this.#backoffMs[Math.min(this.#failures - 1, this.#backoffMs.length - 1)];
    const delay = Math.round(base * (0.8 + this.#random() * 0.4));
    this.#logger.warn(
      `[relay] ${reason}; reconnect in ${delay}ms (failures=${this.#failures})`,
    );
    this.#setTimer("reconnect", delay, () => {
      if (!this.#stopped) this.#connect();
    });
  }

  #teardown() {
    this.#generation += 1;
    for (const handle of this.#timers.values()) clearTimeout(handle);
    this.#timers.clear();
    this.#liveEose = false;
    this.#backfill = null;
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {
        // 閉じられなくても新しい接続を作るので無視する
      }
    }
  }

  #setTimer(name, ms, fn) {
    this.#clearTimer(name);
    const handle = setTimeout(() => {
      this.#timers.delete(name);
      fn();
    }, ms);
    this.#timers.set(name, handle);
  }

  #clearTimer(name) {
    const handle = this.#timers.get(name);
    if (handle !== undefined) {
      clearTimeout(handle);
      this.#timers.delete(name);
    }
  }
}

/** 最近見たイベント ID を上限つきで覚えておく（live と backfill の重複を弾く）。 */
export class RecentIds {
  #max;
  #set = new Set();

  constructor(max) {
    this.#max = max;
  }

  has(id) {
    return this.#set.has(id);
  }

  add(id) {
    this.#set.add(id);
    if (this.#set.size > this.#max) {
      this.#set.delete(this.#set.values().next().value);
    }
  }
}
