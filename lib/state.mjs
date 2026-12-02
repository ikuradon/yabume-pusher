/**
 * 「どこまで処理したか」（cursor）を Redis に保存する。
 *
 * - mark() はメモリ上の最大値を進めるだけで、flush() でまとめて書く。
 * - getSince() は再接続のときに取り直しを始める時刻を返す。
 *   cursor がまだない（初めて動かした）ときは null を返し、取り直さない。
 */
export class Cursor {
  #redis;
  #key;
  #overlapSec;
  #maxCatchupSec;
  #now;
  #logger;
  #pending = null;
  #written = null;

  constructor({
    redis,
    key = "pusher:cursor",
    overlapSec = 120,
    maxCatchupSec = 3600,
    now = Date.now,
    logger = console,
  }) {
    this.#redis = redis;
    this.#key = key;
    this.#overlapSec = overlapSec;
    this.#maxCatchupSec = maxCatchupSec;
    this.#now = now;
    this.#logger = logger;
  }

  async getSince(nowSec) {
    let stored = this.#pending;
    if (stored == null) {
      try {
        const value = await this.#redis.get(this.#key);
        stored = value == null ? null : Number(value);
      } catch (err) {
        this.#logger.error(`[cursor] read failed: ${err?.message ?? err}`);
        return null;
      }
    }
    if (stored == null || !Number.isFinite(stored)) return null;
    return Math.max(stored - this.#overlapSec, nowSec - this.#maxCatchupSec);
  }

  mark(createdAt) {
    if (!Number.isFinite(createdAt)) return;
    // 未来の created_at で cursor が先に進みすぎないよう、現在時刻で頭打ちにする
    const sec = Math.min(createdAt, Math.floor(this.#now() / 1000));
    if (this.#pending == null || sec > this.#pending) this.#pending = sec;
  }

  async flush() {
    const value = this.#pending;
    if (value == null || value === this.#written) return;
    try {
      await this.#redis.set(this.#key, String(value));
      this.#written = value;
    } catch (err) {
      this.#logger.error(`[cursor] write failed: ${err?.message ?? err}`);
    }
  }
}

/**
 * 「このイベントをこの人に送った」を Redis に記録し、二重送信を防ぐ。
 * Redis が使えないときは送る側に倒す（届かないより重複のほうがよい）。
 */
export const createDeliveryClaim =
  ({ redis, ttlSec = 7200, logger = console }) =>
  async (eventId, receiverHex) => {
    try {
      const result = await redis.set(
        `pusher:sent:${eventId}:${receiverHex}`,
        "1",
        "EX",
        ttlSec,
        "NX",
      );
      return result === "OK";
    } catch (err) {
      logger.error(`[dedupe] failed: ${err?.message ?? err}`);
      return true;
    }
  };

/** bot の push-settings で書かれた設定を読む（キーがなければ kind 1 だけオン）。 */
export const createCheckEnabled =
  ({ redis, defaultOnKinds = [1], logger = console }) =>
  async (pubkey, kind) => {
    try {
      const value = await redis.get(`push-${pubkey}-${kind}`);
      if (value === "1") return true;
      if (value === "0") return false;
      return value === null && defaultOnKinds.includes(kind);
    } catch (err) {
      logger.error(`[settings] read failed: ${err?.message ?? err}`);
      return false;
    }
  };
