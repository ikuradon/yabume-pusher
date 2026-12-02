import axios from "axios";

/** ntfy に JSON で publish する関数を作る。HTTP のエラーは status で返し、通信の失敗は例外にする。 */
export const createNtfyPost =
  ({ url, token, timeoutMs = 10_000 }) =>
  async (body) => {
    const res = await axios.post(url, body, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: timeoutMs,
      validateStatus: () => true,
    });
    return { status: res.status, retryAfter: res.headers?.["retry-after"] };
  };

/** Retry-After（秒数か HTTP 日付）をミリ秒にする。読めなければ null。 */
export const parseRetryAfter = (value, now = Date.now()) => {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
};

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
