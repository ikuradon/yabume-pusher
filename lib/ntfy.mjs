import axios from "axios";

export const DEFAULT_RETRY_BACKOFF_MS = [
  1000, 2000, 5000, 10_000, 30_000, 60_000, 120_000, 300_000,
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const axiosPost = async (url, body, headers) => {
  const res = await axios.post(url, body, {
    headers,
    timeout: 10_000,
    validateStatus: () => true,
  });
  return { status: res.status };
};

const isRetryable = (status) =>
  status === 408 || status === 429 || status >= 500;

/** UTF-8 で maxBytes 以下になるように文字単位で切り詰める。 */
export const truncateUtf8 = (text, maxBytes, suffix = "…") => {
  if (typeof text !== "string") return text;
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const budget = maxBytes - Buffer.byteLength(suffix);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return out + suffix;
};

/**
 * ntfy に JSON で publish する。失敗しても例外は投げない。
 *
 * - 429・408・5xx・ネットワークエラー: バックオフして再送（最初の送信から maxAgeMs まで）
 * - 413: 本文を maxMessageBytes に縮めて 1 回だけ送り直す
 * - それ以外の 4xx（403 など）: 再送しない
 */
export class NtfyPublisher {
  #url;
  #token;
  #post;
  #sleep;
  #now;
  #logger;
  #backoffMs;
  #maxAgeMs;
  #maxMessageBytes;

  stats = { ok: 0, retried: 0, shrunk: 0, dropped: 0 };

  constructor({
    url,
    token,
    post = axiosPost,
    sleep: sleepFn = sleep,
    now = Date.now,
    logger = console,
    backoffMs = DEFAULT_RETRY_BACKOFF_MS,
    maxAgeMs = 3_600_000,
    maxMessageBytes = 2048,
  }) {
    this.#url = url;
    this.#token = token;
    this.#post = post;
    this.#sleep = sleepFn;
    this.#now = now;
    this.#logger = logger;
    this.#backoffMs = backoffMs;
    this.#maxAgeMs = maxAgeMs;
    this.#maxMessageBytes = maxMessageBytes;
  }

  /**
   * @param {{topic: string, title: string, message: string, tags: string[], actions: object[]}} body
   * @param {string} eventId ログ用（宛先や本文はログに出さない）
   * @returns {Promise<"ok" | "dropped">}
   */
  async publish(body, eventId) {
    const headers = { Authorization: `Bearer ${this.#token}` };
    const startedAt = this.#now();
    let payload = body;
    let shrunk = false;

    for (let attempt = 1; ; attempt += 1) {
      let status = null;
      let error = null;
      try {
        ({ status } = await this.#post(this.#url, payload, headers));
      } catch (err) {
        error = err;
      }

      if (error == null && status >= 200 && status < 300) {
        this.stats.ok += 1;
        return "ok";
      }

      const reason = error
        ? `error=${error.code ?? error.message}`
        : `status=${status}`;

      if (status === 413 && !shrunk) {
        shrunk = true;
        this.stats.shrunk += 1;
        payload = {
          ...payload,
          message: truncateUtf8(payload.message, this.#maxMessageBytes),
        };
        this.#logger.warn(
          `[ntfy] event=${eventId} ${reason}; shrinking message`,
        );
        continue;
      }

      const delay =
        this.#backoffMs[Math.min(attempt - 1, this.#backoffMs.length - 1)];
      const retryable = error != null || isRetryable(status);
      if (!retryable || this.#now() - startedAt + delay > this.#maxAgeMs) {
        this.stats.dropped += 1;
        this.#logger.warn(
          `[ntfy] event=${eventId} ${reason}; dropped after ${attempt} attempt(s)`,
        );
        return "dropped";
      }

      this.stats.retried += 1;
      this.#logger.warn(
        `[ntfy] event=${eventId} ${reason}; retry ${attempt} in ${delay}ms`,
      );
      await this.#sleep(delay);
    }
  }
}
