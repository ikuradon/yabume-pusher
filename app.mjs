import "dotenv/config";
import "websocket-polyfill";
import { Redis } from "ioredis";
import { errorCode, errorSummary } from "./lib/log.mjs";
import { createEventHandler, KINDS } from "./lib/notify.mjs";
import { createNtfyPost } from "./lib/ntfy.mjs";
import { Outbox, OutboxWorker } from "./lib/outbox.mjs";
import { RelayWatcher } from "./lib/relay.mjs";
import { createCheckEnabled, Cursor } from "./lib/state.mjs";

// RELAY_URL: 購読に使うリレー（本番では内部の ws://strfry-relay:7777 を想定）
// PUBLIC_RELAY_URL: 通知の nevent に入れるリレー（利用者から見える URL）
// PUSH_URL: ntfy（本番では pusher 専用ネットワーク上の ntfy を想定）
const RELAY_URL = process.env.RELAY_URL;
const PUBLIC_RELAY_URL = process.env.PUBLIC_RELAY_URL || "wss://yabu.me/";
const PUSH_URL = process.env.PUSH_URL;
const PUSH_TOKEN = process.env.PUSH_TOKEN;

const numberEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const CATCHUP_MAX_SEC = numberEnv("CATCHUP_MAX_SEC", 3600);
const IDLE_TIMEOUT_SEC = numberEnv("IDLE_TIMEOUT_SEC", 300);
const STATS_INTERVAL_SEC = numberEnv("STATS_INTERVAL_SEC", 600);
// ntfy 2.11 は同時に publish すると 403/500 を返すことがあるので、既定は 1 本ずつ
const NTFY_CONCURRENCY = numberEnv("NTFY_CONCURRENCY", 1);
const NTFY_RATE_PER_SEC = numberEnv("NTFY_RATE_PER_SEC", 10);
const OUTBOX_MAX = numberEnv("OUTBOX_MAX", 50_000);

// Redis が落ちているときに待ち続けないよう、コマンドには期限を付け、接続がないときはすぐ失敗させる
const redis = new Redis(process.env.REDIS_URL, {
  commandTimeout: 5000,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
});
let lastRedisError = null;
redis.on("error", (err) => {
  // ioredis は自分で再接続する。同じエラーを連続で出さない。
  const code = errorCode(err, "redis_error");
  if (code !== lastRedisError) console.error(`[redis] error code=${code}`);
  lastRedisError = code;
});
redis.on("ready", () => {
  if (lastRedisError) console.log("[redis] ready");
  lastRedisError = null;
});

const cursor = new Cursor({ redis, maxCatchupSec: CATCHUP_MAX_SEC });
const outbox = new Outbox({
  redis,
  maxSize: OUTBOX_MAX,
  maxAgeMs: CATCHUP_MAX_SEC * 1000,
});
const worker = new OutboxWorker({
  outbox,
  post: createNtfyPost({ url: PUSH_URL, token: PUSH_TOKEN }),
  concurrency: NTFY_CONCURRENCY,
  ratePerSec: NTFY_RATE_PER_SEC,
});
const stats = {};
const handleEvent = createEventHandler({
  checkEnabled: createCheckEnabled({ redis }),
  enqueue: (job) => outbox.enqueue(job),
  onQueued: () => worker.kick(),
  publicRelayUrl: PUBLIC_RELAY_URL,
  stats,
  maxAgeSec: CATCHUP_MAX_SEC,
});

let shuttingDown = false;
const shutdown = async (code) => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Redis が落ちていると flush が返ってこないので、待つのは 3 秒まで
  setTimeout(() => process.exit(code), 3000);
  watcher.stop();
  worker.stop();
  await cursor.flush();
  redis.disconnect();
  process.exit(code);
};

const watcher = new RelayWatcher({
  url: RELAY_URL,
  filters: [
    {
      kinds: [
        KINDS.SHORT_TEXT_NOTE,
        KINDS.CHANNEL_MESSAGE,
        KINDS.ENCRYPTED_DIRECT_MESSAGE,
        KINDS.ZAP,
      ],
    },
  ],
  getSince: (nowSec) => cursor.getSince(nowSec),
  // 送信待ちの列に積み終えた範囲だけ cursor を進める
  onWatermark: (sec) => cursor.mark(sec),
  onEvent: async (ev) => {
    stats.received = (stats.received ?? 0) + 1;
    await handleEvent(ev);
  },
  // 取り切れなかった範囲は Redis に残しておく（監視と、あとで手で回収するため）
  onGap: (gap) => {
    redis
      .multi()
      .lpush("pusher:gaps", JSON.stringify({ ...gap, at: Date.now() }))
      .ltrim("pusher:gaps", 0, 99)
      .exec()
      .catch((err) =>
        console.error(`[relay] gap_record_failed code=${errorCode(err)}`),
      );
  },
  idleTimeoutMs: IDLE_TIMEOUT_SEC * 1000,
  maxFailures: 10,
  onGiveUp: () => {
    // プロセスの中で戻せなかったので、docker の restart に任せる
    void shutdown(1);
  },
});

setInterval(() => void cursor.flush(), 5000);
setInterval(async () => {
  let outboxSize = null;
  try {
    outboxSize = await outbox.size();
  } catch {
    outboxSize = null;
  }
  console.log(
    `[stats] ${JSON.stringify({
      ...stats,
      outbox: outboxSize,
      ntfy: worker.stats,
      relay: { ...watcher.status, ...watcher.stats },
    })}`,
  );
}, STATS_INTERVAL_SEC * 1000);

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));
process.on("unhandledRejection", (err) => {
  console.error(`[fatal] unhandled_rejection ${errorSummary(err)}`);
  void shutdown(1);
});
process.on("uncaughtException", (err) => {
  console.error(`[fatal] uncaught_exception ${errorSummary(err)}`);
  void shutdown(1);
});

console.log("[pusher] start");
worker.start();
watcher.start();
