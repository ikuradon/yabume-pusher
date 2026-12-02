import { errorCode } from "./log.mjs";

/**
 * 「どこまで処理したか」（cursor）を Redis に保存する。
 *
 * - mark() はメモリ上の値を進めるだけで、flush() でまとめて書く。
 *   mark() には「これより前は全部処理し終えた」時刻だけを渡すこと（RelayWatcher の watermark）。
 * - getSince() は再接続のときに取り直しを始める時刻を返す。
 *   キーがない（初めて動かした）ときは null。Redis が読めないときは例外を投げる
 *   （初回起動と区別し、読めるようになるまで取り直しを保留させるため）。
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
      const value = await this.#redis.get(this.#key);
      if (value == null) return null;
      stored = Number(value);
      if (!Number.isFinite(stored)) {
        // 壊れた値は、取りこぼしを避けるため上限いっぱいまで取り直す
        this.#logger.error("[cursor] invalid_value");
        return nowSec - this.#maxCatchupSec;
      }
    }
    return Math.max(stored - this.#overlapSec, nowSec - this.#maxCatchupSec);
  }

  mark(sec) {
    if (!Number.isFinite(sec)) return;
    // 未来の時刻で cursor が先に進みすぎないよう、現在時刻で頭打ちにする
    const value = Math.min(Math.floor(sec), Math.floor(this.#now() / 1000));
    if (this.#pending == null || value > this.#pending) this.#pending = value;
  }

  async flush() {
    const value = this.#pending;
    if (value == null || value === this.#written) return;
    try {
      await this.#redis.set(this.#key, String(value));
      this.#written = value;
    } catch (err) {
      this.#logger.error(`[cursor] write_failed code=${errorCode(err)}`);
    }
  }
}

/**
 * bot の push-settings で書かれた設定を読む（キーがなければ kind 1 だけオン）。
 * Redis が読めないときは例外を投げる（「オフ」と区別して、処理を保留させるため）。
 */
export const createCheckEnabled =
  ({ redis, defaultOnKinds = [1] }) =>
  async (pubkey, kind) => {
    const value = await redis.get(`push-${pubkey}-${kind}`);
    if (value === "1") return true;
    if (value === "0") return false;
    return value === null && defaultOnKinds.includes(kind);
  };
