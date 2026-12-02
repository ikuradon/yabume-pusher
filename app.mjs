import "dotenv/config";
import "websocket-polyfill";
import { Redis } from "ioredis";
import { createEventHandler, KINDS } from "./lib/notify.mjs";
import { NtfyPublisher } from "./lib/ntfy.mjs";
import { RelayWatcher } from "./lib/relay.mjs";
import {
  createCheckEnabled,
  createDeliveryClaim,
  Cursor,
} from "./lib/state.mjs";

// RELAY_URL: 購読に使うリレー（本番では内部の ws://strfry-relay:7777 を想定）
// PUBLIC_RELAY_URL: 通知の nevent に入れるリレー（利用者から見える URL）
// PUSH_URL: ntfy（本番では内部の http://ntfy:2586/ を想定）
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

const redis = new Redis(process.env.REDIS_URL);
let lastRedisError = null;
redis.on("error", (err) => {
  // ioredis は自分で再接続する。同じエラーを連続で出さない。
  const code = err?.code ?? err?.message;
  if (code !== lastRedisError) console.error(`[redis] ${code}`);
  lastRedisError = code;
});
redis.on("ready", () => {
  lastRedisError = null;
});

const cursor = new Cursor({ redis, maxCatchupSec: CATCHUP_MAX_SEC });
const publisher = new NtfyPublisher({
  url: PUSH_URL,
  token: PUSH_TOKEN,
  maxAgeMs: CATCHUP_MAX_SEC * 1000,
});
const stats = {};
const handleEvent = createEventHandler({
  checkEnabled: createCheckEnabled({ redis }),
  claimDelivery: createDeliveryClaim({ redis }),
  publish: (body, eventId) => publisher.publish(body, eventId),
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
  onCaughtUp: (sec) => cursor.mark(sec),
  onEvent: async (ev, { caughtUp }) => {
    stats.received = (stats.received ?? 0) + 1;
    await handleEvent(ev);
    // 取り直しが終わる前に cursor を進めると、落ちたときに残りを取りこぼすので待つ
    if (caughtUp) cursor.mark(ev.created_at);
  },
  idleTimeoutMs: IDLE_TIMEOUT_SEC * 1000,
  maxFailures: 10,
  onGiveUp: () => {
    // プロセスの中で戻せなかったので、docker の restart に任せる
    void shutdown(1);
  },
});

setInterval(() => void cursor.flush(), 5000);
setInterval(() => {
  console.log(
    `[stats] ${JSON.stringify({ ...stats, ntfy: publisher.stats, relay: watcher.status })}`,
  );
}, STATS_INTERVAL_SEC * 1000);

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));
process.on("unhandledRejection", (err) => {
  console.error("[fatal] unhandled rejection", err);
  void shutdown(1);
});
process.on("uncaughtException", (err) => {
  console.error("[fatal] uncaught exception", err);
  void shutdown(1);
});

console.log(`[pusher] start relay=${RELAY_URL}`);
watcher.start();
