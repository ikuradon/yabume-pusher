import { matchFilters, validateEvent, verifySignature } from "nostr-tools";
import { errorCode } from "./log.mjs";

export const LIVE_SUB_ID = "live";
export const DEFAULT_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000, 60000];

const OPEN = 1;

/**
 * リレーへの接続と購読を見張り、イベントを 1 件ずつ処理に回すクラス。
 *
 * - 接続が開いてから REQ を送る（nostr-tools 1.x の relayInit は 1 秒で REQ を捨てていた）。
 * - live の REQ に EOSE が来なければ、また EOSE のあと検証済みのイベントが idleTimeoutMs
 *   来なければ張り直す。切断・エラー・タイムアウト・処理の失敗では指数バックオフで再接続する。
 * - 再接続のたびに getSince() の時刻から接続した時刻までを取り直す（ページング付き）。
 *   ページは、そのページのイベントの処理が全部終わってから次を取る。
 * - 処理の完了は EOSE とは別に数える。「これより前は全部処理し終えた」時刻（watermark）だけを
 *   onWatermark に渡す。取り直しが終わるまで、処理に失敗したものがあるうちは進めない。
 * - 処理に成功したイベントだけを「処理済み」として覚える（失敗したものは取り直しで再処理する）。
 */
export class RelayWatcher {
  #url;
  #filters;
  #kinds;
  #onEvent;
  #onWatermark;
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
  #concurrency;
  #maxQueue;
  #maxQueueBytes;
  #onGap;

  #ws = null;
  #conn = null;
  #generation = 0;
  #failures = 0;
  #timers = new Map();
  #stopped = true;
  #seen;

  stats = { notices: 0, saturated: 0, truncated: 0, overflow: 0 };

  constructor({
    url,
    filters,
    onEvent,
    onWatermark = () => {},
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
    maxBackfillPages = 2000,
    concurrency = 8,
    seenMax = 50_000,
    maxQueue = 5000,
    maxQueueBytes = 16 * 1024 * 1024,
    onGap = () => {},
  }) {
    this.#url = url;
    this.#filters = filters;
    this.#kinds = [...new Set(filters.flatMap((f) => f.kinds ?? []))];
    this.#onEvent = onEvent;
    this.#onWatermark = onWatermark;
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
    this.#concurrency = concurrency;
    this.#maxQueue = maxQueue;
    this.#maxQueueBytes = maxQueueBytes;
    this.#onGap = onGap;
    this.#seen = new RecentIds(seenMax);
  }

  get status() {
    const conn = this.#conn;
    return {
      connected: this.#ws?.readyState === OPEN,
      subscribed: conn?.liveEose ?? false,
      caughtUp: conn?.caughtUp ?? false,
      healthy: conn?.healthy ?? false,
      inflight: conn?.inflight.size ?? 0,
      queued: conn?.queue.length ?? 0,
      queueBytes: conn?.queueBytes ?? 0,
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
    const conn = {
      gen,
      liveSince: null,
      liveEose: false,
      caughtUp: false,
      healthy: false,
      backfill: null,
      inflight: new Map(),
      queue: [],
      queueBytes: 0,
      running: 0,
    };
    this.#conn = conn;

    let ws;
    try {
      ws = new this.#WebSocket(this.#url);
    } catch (err) {
      this.#fail(gen, `connect_error_${errorCode(err)}`);
      return;
    }
    this.#ws = ws;
    this.#setTimer("connect", this.#connectTimeoutMs, () =>
      this.#fail(gen, "connect_timeout"),
    );

    ws.onopen = () => {
      if (gen !== this.#generation) return;
      this.#clearTimer("connect");
      this.#onOpen(conn).catch((err) =>
        this.#fail(gen, `open_failed_${errorCode(err)}`),
      );
    };
    ws.onmessage = (msg) => {
      if (gen !== this.#generation) return;
      this.#onMessage(conn, msg.data);
    };
    ws.onerror = () => {
      if (gen !== this.#generation) return;
      this.#fail(gen, "socket_error");
    };
    ws.onclose = () => {
      if (gen !== this.#generation) return;
      this.#fail(gen, "socket_closed");
    };
  }

  async #onOpen(conn) {
    conn.liveSince = this.#nowSec();
    this.#send([
      "REQ",
      LIVE_SUB_ID,
      ...this.#filters.map((f) => ({ ...f, since: conn.liveSince })),
    ]);
    this.#setTimer("eose", this.#eoseTimeoutMs, () =>
      this.#fail(conn.gen, "live_eose_timeout"),
    );

    let since;
    try {
      since = await this.#getSince(conn.liveSince);
    } catch (err) {
      // 読めないのは「初回」ではない。取り直しができるようになるまで接続ごとやり直す
      this.#fail(conn.gen, `cursor_read_failed_${errorCode(err)}`);
      return;
    }
    if (conn.gen !== this.#generation) return;
    if (since == null || since >= conn.liveSince) {
      this.#finishBackfill(conn);
      return;
    }
    conn.backfill = {
      ranges: [{ since, until: conn.liveSince, kinds: this.#kinds }],
      page: null,
      pages: 0,
      events: 0,
    };
    this.#logger.log(
      `[relay] backfill_start since=${since} until=${conn.liveSince}`,
    );
    this.#nextPage(conn);
  }

  #nextPage(conn) {
    const b = conn.backfill;
    const range = b.ranges.pop();
    if (!range) {
      this.#logger.log(
        `[relay] backfill_done pages=${b.pages} events=${b.events}`,
      );
      this.#finishBackfill(conn);
      return;
    }
    if (b.pages >= this.#maxBackfillPages) {
      this.stats.truncated += 1;
      this.#logger.error(
        `[relay] backfill_truncated pages=${b.pages} remaining_until=${range.until}`,
      );
      for (const r of [range, ...b.ranges]) this.#reportGap("truncated", r);
      this.#finishBackfill(conn);
      return;
    }
    b.pages += 1;
    b.page = {
      ...range,
      subId: `bf-${b.pages}`,
      count: 0,
      oldest: Infinity,
      eose: false,
      pending: 0,
    };
    this.#send([
      "REQ",
      b.page.subId,
      {
        kinds: range.kinds,
        since: range.since,
        until: range.until,
        limit: this.#backfillLimit,
      },
    ]);
    this.#setTimer("backfill", this.#eoseTimeoutMs, () =>
      this.#fail(conn.gen, "backfill_eose_timeout"),
    );
  }

  #maybeFinishPage(conn) {
    const b = conn.backfill;
    const page = b?.page;
    if (!page || !page.eose || page.pending > 0) return;
    b.page = null;

    if (page.count >= this.#backfillLimit) {
      if (page.oldest < page.until) {
        // until は境界を含む。oldest の秒に残りがあっても次のページで取れる（重複は処理済みで弾く）
        b.ranges.push({
          since: page.since,
          until: page.oldest,
          kinds: page.kinds,
        });
      } else {
        // 1 ページ全部が同じ秒だった。その秒は kind ごとに分けて取り、残りの範囲は 1 秒前から
        if (page.until - 1 >= page.since) {
          b.ranges.push({
            since: page.since,
            until: page.until - 1,
            kinds: page.kinds,
          });
        }
        if (page.kinds.length > 1) {
          for (const kind of page.kinds) {
            b.ranges.push({
              since: page.until,
              until: page.until,
              kinds: [kind],
            });
          }
        } else {
          this.stats.saturated += 1;
          this.#logger.error(
            `[relay] backfill_second_saturated at=${page.until} kind=${page.kinds[0]}`,
          );
          this.#reportGap("saturated", {
            since: page.until,
            until: page.until,
            kinds: page.kinds,
          });
        }
      }
    }
    this.#nextPage(conn);
  }

  /** 取り切れなかった範囲を知らせる（app が Redis に記録する）。 */
  #reportGap(reason, { since, until, kinds }) {
    try {
      this.#onGap({ reason, since, until, kinds });
    } catch (err) {
      this.#logger.error(`[relay] gap_report_failed code=${errorCode(err)}`);
    }
  }

  #finishBackfill(conn) {
    conn.backfill = null;
    conn.caughtUp = true;
    this.#checkHealthy(conn);
    this.#advance(conn);
  }

  #checkHealthy(conn) {
    if (conn.healthy || !conn.liveEose || !conn.caughtUp) return;
    conn.healthy = true;
    this.#failures = 0;
    this.#logger.log("[relay] subscribed");
  }

  /** 処理し終えた範囲の終わり（watermark）を知らせる。 */
  #advance(conn) {
    if (!conn.caughtUp || conn.gen !== this.#generation) return;
    let mark = this.#nowSec();
    for (const createdAt of conn.inflight.values()) {
      if (createdAt - 1 < mark) mark = createdAt - 1;
    }
    try {
      this.#onWatermark(mark);
    } catch (err) {
      this.#logger.error(`[relay] watermark_failed code=${errorCode(err)}`);
    }
  }

  #onMessage(conn, raw) {
    let data;
    const text = typeof raw === "string" ? raw : raw.toString();
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;
    const page = conn.backfill?.page;
    const size = text.length;

    switch (data[0]) {
      case "EVENT":
        if (data[1] === LIVE_SUB_ID) this.#onLiveEvent(conn, data[2], size);
        else if (page && data[1] === page.subId)
          this.#onBackfillEvent(conn, page, data[2], size);
        return;
      case "EOSE":
        if (data[1] === LIVE_SUB_ID) {
          if (conn.liveEose) return; // 2 回目以降の EOSE は数えない
          conn.liveEose = true;
          this.#clearTimer("eose");
          this.#resetIdle(conn);
          this.#checkHealthy(conn);
        } else if (page && data[1] === page.subId && !page.eose) {
          page.eose = true;
          this.#clearTimer("backfill");
          this.#send(["CLOSE", page.subId]);
          this.#maybeFinishPage(conn);
        }
        return;
      case "CLOSED":
        if (data[1] === LIVE_SUB_ID || (page && data[1] === page.subId)) {
          this.#fail(conn.gen, "closed_by_relay");
        }
        return;
      case "NOTICE":
        // 中身は任意の文字列なのでログに出さない
        this.stats.notices += 1;
        return;
      default:
        return;
    }
  }

  #onLiveEvent(conn, ev, size) {
    if (!this.#isValid(ev) || !matchFilters(this.#filters, ev)) return;
    if (conn.liveEose) this.#resetIdle(conn);
    this.#dispatch(conn, ev, "live", null, size);
  }

  #onBackfillEvent(conn, page, ev, size) {
    // limit に数えられるのはリレーが返した件数なので、検証の前に数える
    page.count += 1;
    if (Number.isInteger(ev?.created_at) && ev.created_at < page.oldest) {
      page.oldest = ev.created_at;
    }
    if (!this.#isValid(ev) || !page.kinds.includes(ev.kind)) return;
    if (ev.created_at < page.since || ev.created_at > page.until) return;
    conn.backfill.events += 1;
    this.#dispatch(conn, ev, "backfill", page, size);
  }

  #isValid(ev) {
    try {
      return !!ev && typeof ev === "object" && this.#verify(ev);
    } catch {
      return false;
    }
  }

  #dispatch(conn, ev, source, page, size = 0) {
    if (this.#seen.has(ev.id) || conn.inflight.has(ev.id)) return;
    if (
      conn.queue.length >= this.#maxQueue ||
      conn.queueBytes + size > this.#maxQueueBytes
    ) {
      // 処理が追い付かない。watermark はここまでの値のまま、張り直して取り直しに任せる
      this.stats.overflow += 1;
      this.#logger.error(
        `[relay] queue_overflow queued=${conn.queue.length} bytes=${conn.queueBytes}`,
      );
      this.#fail(conn.gen, "queue_overflow");
      return;
    }
    conn.inflight.set(ev.id, ev.created_at);
    if (page) page.pending += 1;
    conn.queueBytes += size;
    conn.queue.push({ ev, source, page, size });
    this.#pump(conn);
  }

  #pump(conn) {
    while (conn.running < this.#concurrency && conn.queue.length > 0) {
      const item = conn.queue.shift();
      conn.running += 1;
      Promise.resolve()
        .then(() => this.#onEvent(item.ev, { source: item.source }))
        .then(
          () => {
            this.#seen.add(item.ev.id);
            this.#settle(conn, item, true);
          },
          (err) => {
            this.#logger.error(
              `[relay] handler_failed id=${item.ev.id} code=${errorCode(err)}`,
            );
            this.#settle(conn, item, false);
          },
        );
    }
  }

  #settle(conn, item, ok) {
    conn.running -= 1;
    conn.queueBytes -= item.size;
    if (conn.gen !== this.#generation) return;
    if (!ok) {
      // inflight に残したまま張り直す。watermark はこのイベントを越えない
      this.#fail(conn.gen, "handler_failed");
      return;
    }
    conn.inflight.delete(item.ev.id);
    if (item.page) {
      item.page.pending -= 1;
      this.#maybeFinishPage(conn);
    }
    this.#advance(conn);
    this.#pump(conn);
  }

  #resetIdle(conn) {
    this.#setTimer("idle", this.#idleTimeoutMs, () =>
      this.#fail(conn.gen, "idle_timeout"),
    );
  }

  #send(msg) {
    if (this.#ws?.readyState !== OPEN) {
      throw Object.assign(new Error("socket is not open"), {
        code: "not_open",
      });
    }
    this.#ws.send(JSON.stringify(msg));
  }

  #fail(gen, reason) {
    if (gen !== this.#generation || this.#stopped) return;
    this.#teardown();
    this.#failures += 1;
    if (this.#failures >= this.#maxFailures) {
      this.#logger.error(
        `[relay] give_up reason=${reason} failures=${this.#failures}`,
      );
      this.#onGiveUp(reason);
      return;
    }
    const base =
      this.#backoffMs[Math.min(this.#failures - 1, this.#backoffMs.length - 1)];
    const delay = Math.round(base * (0.8 + this.#random() * 0.4));
    this.#logger.warn(
      `[relay] reconnect reason=${reason} in=${delay}ms failures=${this.#failures}`,
    );
    this.#setTimer("reconnect", delay, () => {
      if (!this.#stopped) this.#connect();
    });
  }

  #teardown() {
    this.#generation += 1;
    for (const handle of this.#timers.values()) clearTimeout(handle);
    this.#timers.clear();
    if (this.#conn) this.#conn.queue = [];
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

/** 最近処理し終えたイベント ID を上限つきで覚えておく。 */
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
