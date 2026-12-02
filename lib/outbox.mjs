import { errorCode } from "./log.mjs";
import { parseRetryAfter, truncateUtf8 } from "./ntfy.mjs";

export const JOBS_KEY = "pusher:outbox:jobs";
export const DUE_KEY = "pusher:outbox:due";
export const EXPIRY_KEY = "pusher:outbox:expiry";
export const DELAYED_PREFIX = "(遅れて通知) ";
export const DEFAULT_RETRY_BACKOFF_MS = [
  1000, 2000, 5000, 10_000, 30_000, 60_000, 120_000, 300_000,
];

const sentKey = (field) => `pusher:sent:${field}`;

export class OutboxFullError extends Error {
  code = "outbox_full";
}

/**
 * sent の有無・既存の job・容量・追加を 1 回で判定する（complete と競合しても送信済みを積み直さない）。
 * KEYS: sent, jobs, due, expiry / ARGV: field, job, now, maxSize, expiresAt
 */
export const ENQUEUE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 'duplicate' end
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then
  redis.call('ZADD', KEYS[3], 'NX', ARGV[3], ARGV[1])
  return 'duplicate'
end
if redis.call('HLEN', KEYS[2]) >= tonumber(ARGV[4]) then return 'full' end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[4], ARGV[5], ARGV[1])
return 'queued'
`;

const execOrThrow = async (multi) => {
  const results = await multi.exec();
  for (const [err] of results ?? []) if (err) throw err;
  return results.map(([, value]) => value);
};

/**
 * Redis に置く送信待ちの列（再起動しても消えない）。
 *
 * - jobs（hash）: `<event id>:<宛先 hex>` → 送る内容と再送の状態
 * - due（sorted set）: 同じキー → 次に送ってよい時刻（ミリ秒）
 * - expiry（sorted set）: 同じキー → 期限（ミリ秒）。期限切れは送らずにまとめて捨てる
 * - sent: 送信に成功したものだけに付ける印（sentTtlSec で消える）
 *
 * 期限は「イベントの created_at（積んだ時刻のほうが早ければそちら）+ maxAgeMs」。
 * 1 時間より古いイベントの通知は送らない、という取り直しの上限とそろえている。
 *
 * pusher は 1 プロセスで動かす前提。ntfy が受け付けたあと sent を付ける前に落ちたときは、
 * 同じ通知がもう一度送られる（取りこぼしより重複を許す）。
 */
export class Outbox {
  #redis;
  #maxSize;
  #sentTtlSec;
  #maxAgeMs;
  #now;

  constructor({
    redis,
    maxSize = 50_000,
    sentTtlSec = 7200,
    maxAgeMs = 3_600_000,
    now = Date.now,
  }) {
    this.#redis = redis;
    this.#maxSize = maxSize;
    this.#sentTtlSec = sentTtlSec;
    this.#maxAgeMs = maxAgeMs;
    this.#now = now;
  }

  /** job の期限（ミリ秒）。 */
  expiresAt(job) {
    if (Number.isFinite(job.expiresAt)) return job.expiresAt;
    const base = Math.min(job.enqueuedAt ?? 0, (job.createdAt ?? 0) * 1000);
    return base + this.#maxAgeMs;
  }

  /** 送信待ちに積む。Redis が使えないとき・列があふれたときは例外を投げる。 */
  async enqueue({ eventId, receiverHex, createdAt, body }) {
    const field = `${eventId}:${receiverHex}`;
    const now = this.#now();
    const job = {
      eventId,
      createdAt,
      enqueuedAt: now,
      attempts: 0,
      shrunk: false,
      body,
    };
    job.expiresAt = this.expiresAt(job);
    const result = await this.#redis.eval(
      ENQUEUE_SCRIPT,
      4,
      sentKey(field),
      JOBS_KEY,
      DUE_KEY,
      EXPIRY_KEY,
      field,
      JSON.stringify(job),
      now,
      this.#maxSize,
      job.expiresAt,
    );
    if (result === "full") throw new OutboxFullError("outbox_full");
    return result === "queued" ? "queued" : "duplicate";
  }

  /** 送る時刻になったものを最大 limit 件取り出し、leaseMs の間は他から見えなくする。 */
  async takeDue(limit, leaseMs) {
    const now = this.#now();
    const fields = await this.#redis.zrangebyscore(
      DUE_KEY,
      "-inf",
      now,
      "LIMIT",
      0,
      limit,
    );
    if (fields.length === 0) return [];
    const values = await this.#redis.hmget(JOBS_KEY, ...fields);
    const multi = this.#redis.multi();
    const jobs = [];
    fields.forEach((field, i) => {
      let job = null;
      try {
        job = values[i] == null ? null : JSON.parse(values[i]);
      } catch {
        job = null;
      }
      if (job == null) {
        multi
          .zrem(DUE_KEY, field)
          .hdel(JOBS_KEY, field)
          .zrem(EXPIRY_KEY, field);
      } else {
        multi.zadd(DUE_KEY, "XX", now + leaseMs, field);
        jobs.push({ field, job });
      }
    });
    await execOrThrow(multi);
    return jobs;
  }

  async complete(field) {
    await execOrThrow(
      this.#redis
        .multi()
        .set(sentKey(field), "1", "EX", this.#sentTtlSec)
        .hdel(JOBS_KEY, field)
        .zrem(DUE_KEY, field)
        .zrem(EXPIRY_KEY, field),
    );
  }

  async reschedule(field, job, at) {
    await execOrThrow(
      this.#redis
        .multi()
        .hset(JOBS_KEY, field, JSON.stringify(job))
        .zadd(DUE_KEY, at, field),
    );
  }

  async drop(field) {
    await execOrThrow(
      this.#redis
        .multi()
        .hdel(JOBS_KEY, field)
        .zrem(DUE_KEY, field)
        .zrem(EXPIRY_KEY, field),
    );
  }

  /** 期限を過ぎたものを最大 limit 件捨て、捨てた件数を返す。 */
  async purgeExpired(limit = 1000) {
    const fields = await this.#redis.zrangebyscore(
      EXPIRY_KEY,
      "-inf",
      this.#now(),
      "LIMIT",
      0,
      limit,
    );
    if (fields.length === 0) return 0;
    const multi = this.#redis.multi();
    for (const field of fields) {
      multi.hdel(JOBS_KEY, field).zrem(DUE_KEY, field).zrem(EXPIRY_KEY, field);
    }
    await execOrThrow(multi);
    return fields.length;
  }

  size() {
    return this.#redis.hlen(JOBS_KEY);
  }
}

const isRetryable = (status) =>
  status === 408 || status === 429 || status >= 500;

/** 送信レートの上限（トークンバケット）。 */
class TokenBucket {
  #rate;
  #capacity;
  #tokens;
  #updatedAt;
  #now;

  constructor(ratePerSec, now) {
    this.#rate = ratePerSec;
    this.#capacity = Math.max(1, ratePerSec);
    this.#tokens = this.#capacity;
    this.#now = now;
    this.#updatedAt = now();
  }

  #refill() {
    const now = this.#now();
    this.#tokens = Math.min(
      this.#capacity,
      this.#tokens + ((now - this.#updatedAt) / 1000) * this.#rate,
    );
    this.#updatedAt = now;
  }

  take(max) {
    this.#refill();
    const n = Math.min(max, Math.floor(this.#tokens));
    this.#tokens -= n;
    return n;
  }

  refund(n) {
    this.#tokens = Math.min(this.#capacity, this.#tokens + n);
  }

  msUntilNext() {
    this.#refill();
    return Math.max(1, Math.ceil(((1 - this.#tokens) / this.#rate) * 1000));
  }
}

/**
 * 送信待ちの列から ntfy に送る。
 *
 * - 並列数（concurrency）と送信レート（ratePerSec）に上限がある
 * - 429・408・5xx・通信の失敗: バックオフ（ジッター付き、Retry-After があればそれ以上）で再送。
 *   429 のときは全体を止めて、復旧時に一斉に送らないようにする
 * - 413: 本文を maxMessageBytes に縮めて 1 回だけ送り直す
 * - 403: ntfy 2.11 の同時実行の不具合で一時的に出ることがあるので max403Retries 回まで再送
 * - それ以外の 4xx: 捨てる
 * - 期限（Outbox.expiresAt）を過ぎたものは送らない。POST の直前にも確かめ、
 *   全体が止まっている間も期限切れの掃除は続ける
 * - 待ち時間は maxWaitMs（既定 1 秒）以下に丸め、Retry-After は期限までに丸める
 * - 5 分より古いイベントの通知には「(遅れて通知)」を付ける（送る時点で判定）
 */
export class OutboxWorker {
  #outbox;
  #post;
  #logger;
  #now;
  #random;
  #concurrency;
  #leaseMs;
  #backoffMs;
  #maxMessageBytes;
  #maxWaitMs;
  #purgeBatch;
  #purgeMaxBatches;
  #max403Retries;
  #lastPurgeAt = -Infinity;
  #delayedAfterSec;
  #pollMs;
  #bucket;

  #running = 0;
  #pending = new Set();
  #pauseUntil = 0;
  #stopped = true;
  #wake = null;
  #timer = null;
  #lastTakeError = null;

  stats = {
    ok: 0,
    retried: 0,
    shrunk: 0,
    dropped: 0,
    expired: 0,
    rateLimited: 0,
  };

  constructor({
    outbox,
    post,
    logger = console,
    now = Date.now,
    random = Math.random,
    concurrency = 4,
    ratePerSec = 10,
    leaseMs = 60_000,
    backoffMs = DEFAULT_RETRY_BACKOFF_MS,
    maxMessageBytes = 2048,
    delayedAfterSec = 300,
    pollMs = 500,
    maxWaitMs = 1000,
    purgeBatch = 1000,
    purgeMaxBatches = 100,
    max403Retries = 2,
  }) {
    this.#outbox = outbox;
    this.#post = post;
    this.#logger = logger;
    this.#now = now;
    this.#random = random;
    this.#concurrency = concurrency;
    this.#leaseMs = leaseMs;
    this.#backoffMs = backoffMs;
    this.#maxMessageBytes = maxMessageBytes;
    this.#delayedAfterSec = delayedAfterSec;
    this.#pollMs = pollMs;
    this.#maxWaitMs = maxWaitMs;
    this.#purgeBatch = purgeBatch;
    this.#purgeMaxBatches = purgeMaxBatches;
    this.#max403Retries = max403Retries;
    this.#bucket = new TokenBucket(ratePerSec, now);
  }

  get running() {
    return this.#running;
  }

  start() {
    if (!this.#stopped) return;
    this.#stopped = false;
    void this.#loop();
  }

  stop() {
    this.#stopped = true;
    this.kick();
  }

  /** 新しく積んだときなどに、待っているループを起こす。 */
  kick() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  /** 送信中のものが全部終わるまで待つ（テストと終了処理用）。 */
  async idle() {
    while (this.#pending.size > 0) await Promise.all([...this.#pending]);
  }

  async #loop() {
    while (!this.#stopped) {
      let delay;
      try {
        delay = await this.runOnce();
        this.#lastTakeError = null;
      } catch (err) {
        // Redis が落ちている間、同じエラーを 1 秒ごとに出さない
        const code = errorCode(err);
        if (code !== this.#lastTakeError) {
          this.#logger.error(`[outbox] take_failed code=${code}`);
        }
        this.#lastTakeError = code;
        delay = 1000;
      }
      if (delay > 0 && !this.#stopped) {
        const wait = Math.min(Math.max(1, delay), this.#maxWaitMs);
        await new Promise((resolve) => {
          this.#wake = resolve;
          this.#timer = setTimeout(() => this.kick(), wait);
        });
      }
    }
  }

  /** 1 回分の取り出しと送信の開始。次に呼ぶまで待つミリ秒を返す。 */
  async runOnce() {
    // 期限切れの掃除は、全体が止まっている間も 1 秒ごとに続ける
    if (this.#now() - this.#lastPurgeAt >= 1000) {
      this.#lastPurgeAt = this.#now();
      await this.purgeExpired();
    }
    const now = this.#now();
    if (now < this.#pauseUntil) {
      return Math.min(this.#pauseUntil - now, this.#maxWaitMs);
    }
    const free = this.#concurrency - this.#running;
    if (free <= 0) return this.#pollMs;
    const allowance = this.#bucket.take(free);
    if (allowance === 0) return this.#bucket.msUntilNext();

    let jobs;
    try {
      jobs = await this.#outbox.takeDue(allowance, this.#leaseMs);
    } catch (err) {
      this.#bucket.refund(allowance);
      throw err;
    }
    this.#bucket.refund(allowance - jobs.length);
    if (jobs.length === 0) return this.#pollMs;

    for (const item of jobs) {
      this.#running += 1;
      const p = this.#send(item).finally(() => {
        this.#running -= 1;
        this.#pending.delete(p);
        this.kick();
      });
      this.#pending.add(p);
    }
    return 0;
  }

  /** 期限切れを捨てる。1 回で最大 purgeBatch × purgeMaxBatches 件。 */
  async purgeExpired() {
    let total = 0;
    for (let i = 0; i < this.#purgeMaxBatches; i += 1) {
      const n = await this.#outbox.purgeExpired(this.#purgeBatch);
      total += n;
      if (n < this.#purgeBatch) break;
    }
    if (total > 0) {
      this.stats.expired += total;
      this.#logger.warn(`[outbox] expired count=${total}`);
    }
    return total;
  }

  #jitter(ms) {
    return Math.round(ms * (0.5 + this.#random()));
  }

  async #send({ field, job }) {
    const expiresAt = this.#outbox.expiresAt(job);
    if (this.#now() >= expiresAt) {
      try {
        await this.#outbox.drop(field);
        this.stats.expired += 1;
        this.#logger.warn(`[ntfy] event=${job.eventId} expired before_send`);
      } catch (err) {
        this.#logger.error(
          `[outbox] update_failed event=${job.eventId} code=${errorCode(err)}`,
        );
      }
      return;
    }
    const ageSec = Math.floor(this.#now() / 1000) - job.createdAt;
    const body =
      ageSec > this.#delayedAfterSec
        ? { ...job.body, title: DELAYED_PREFIX + job.body.title }
        : job.body;

    let status = null;
    let retryAfter = null;
    let error = null;
    try {
      ({ status, retryAfter } = await this.#post(body));
    } catch (err) {
      error = err;
    }
    const reason = error
      ? `error=${errorCode(error, "network_error")}`
      : `status=${status}`;

    try {
      if (error == null && status >= 200 && status < 300) {
        await this.#outbox.complete(field);
        this.stats.ok += 1;
        return;
      }

      if (status === 413 && !job.shrunk) {
        job.shrunk = true;
        job.body = {
          ...job.body,
          message: truncateUtf8(job.body.message, this.#maxMessageBytes),
        };
        await this.#outbox.reschedule(field, job, this.#now());
        this.stats.shrunk += 1;
        this.#logger.warn(`[ntfy] event=${job.eventId} ${reason} shrink`);
        return;
      }

      // ntfy 2.11 は同時に publish すると、権限があっても 403 を返すことがある（ローカルで再現）。
      // 数回までは再送し、それでも 403 なら捨てる
      const transient403 =
        status === 403 && (job.forbidden ?? 0) < this.#max403Retries;
      if (transient403) job.forbidden = (job.forbidden ?? 0) + 1;

      if (error == null && !isRetryable(status) && !transient403) {
        await this.#outbox.drop(field);
        this.stats.dropped += 1;
        this.#logger.warn(`[ntfy] event=${job.eventId} ${reason} drop`);
        return;
      }

      job.attempts += 1;
      const now = this.#now();
      const base =
        this.#backoffMs[Math.min(job.attempts - 1, this.#backoffMs.length - 1)];
      // Retry-After が長すぎても、期限より先には延ばさない
      const hinted = parseRetryAfter(retryAfter, now);
      const delay = Math.min(
        Math.max(this.#jitter(base), hinted ?? 0),
        Math.max(0, expiresAt - now),
      );
      if (status === 429) {
        this.stats.rateLimited += 1;
        this.#pauseUntil = Math.max(this.#pauseUntil, now + delay);
      }
      if (now + delay >= expiresAt) {
        await this.#outbox.drop(field);
        this.stats.expired += 1;
        this.#logger.warn(
          `[ntfy] event=${job.eventId} ${reason} drop attempts=${job.attempts} expired`,
        );
        return;
      }
      await this.#outbox.reschedule(field, job, now + delay);
      this.stats.retried += 1;
      this.#logger.warn(
        `[ntfy] event=${job.eventId} ${reason} retry attempts=${job.attempts} in=${delay}ms`,
      );
    } catch (err) {
      // Redis に書けなかった。lease が切れたら同じ job をもう一度送る
      this.#logger.error(
        `[outbox] update_failed event=${job.eventId} code=${errorCode(err)}`,
      );
    }
  }
}
