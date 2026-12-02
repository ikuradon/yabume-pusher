import { finishEvent, generatePrivateKey, getPublicKey } from "nostr-tools";
import { ENQUEUE_SCRIPT } from "../lib/outbox.mjs";

export const flush = async (times = 10) => {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

export const silentLogger = {
  log() {},
  warn() {},
  error() {},
};

export const recordingLogger = () => {
  const lines = [];
  const push = (...args) => lines.push(args.join(" "));
  return { lines, log: push, warn: push, error: push };
};

export const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const senderKey = generatePrivateKey();

export const pubkeyOf = (sk) => getPublicKey(sk);
export const newKey = () => generatePrivateKey();

export const signedEvent = ({
  kind = 1,
  content = "hello",
  tags = [],
  created_at,
  sk = senderKey,
}) => finishEvent({ kind, content, tags, created_at }, sk);

export class FakeWebSocket {
  static instances = [];

  static reset() {
    FakeWebSocket.instances = [];
  }

  static get last() {
    return FakeWebSocket.instances.at(-1);
  }

  readyState = 0;
  sent = [];

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = 3;
  }

  // ここから下はテストからサーバー側の振る舞いを起こすためのもの
  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  drop() {
    this.readyState = 3;
    this.onclose?.();
  }

  reqs() {
    return this.sent.filter((m) => m[0] === "REQ");
  }
}

/**
 * テストで使う分だけの Redis。down = true にすると全コマンドが失敗する。
 * multi() は exec() のときにまとめて実行する（失敗も ioredis と同じ形で返す）。
 */
export class FakeRedis {
  strings = new Map();
  hashes = new Map();
  zsets = new Map();
  down = false;

  #check() {
    if (this.down) {
      throw Object.assign(new Error("Connection is closed."), {
        code: "ECONNREFUSED",
      });
    }
  }

  #hash(key) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map());
    return this.hashes.get(key);
  }

  #zset(key) {
    if (!this.zsets.has(key)) this.zsets.set(key, new Map());
    return this.zsets.get(key);
  }

  async get(key) {
    this.#check();
    return this.strings.has(key) ? this.strings.get(key) : null;
  }

  async set(key, value, ...args) {
    this.#check();
    if (args.includes("NX") && this.strings.has(key)) return null;
    this.strings.set(key, String(value));
    return "OK";
  }

  async exists(key) {
    this.#check();
    return this.strings.has(key) ? 1 : 0;
  }

  async hlen(key) {
    this.#check();
    return this.#hash(key).size;
  }

  async hsetnx(key, field, value) {
    this.#check();
    const h = this.#hash(key);
    if (h.has(field)) return 0;
    h.set(field, value);
    return 1;
  }

  async hset(key, field, value) {
    this.#check();
    const h = this.#hash(key);
    const added = h.has(field) ? 0 : 1;
    h.set(field, value);
    return added;
  }

  async hmget(key, ...fields) {
    this.#check();
    const h = this.#hash(key);
    return fields.map((f) => (h.has(f) ? h.get(f) : null));
  }

  async hdel(key, field) {
    this.#check();
    return this.#hash(key).delete(field) ? 1 : 0;
  }

  async zadd(key, ...args) {
    this.#check();
    const z = this.#zset(key);
    const nx = args[0] === "NX";
    const xx = args[0] === "XX";
    const [score, member] = nx || xx ? args.slice(1) : args;
    if (nx && z.has(member)) return 0;
    if (xx && !z.has(member)) return 0;
    const added = z.has(member) ? 0 : 1;
    z.set(member, Number(score));
    return added;
  }

  async zrem(key, member) {
    this.#check();
    return this.#zset(key).delete(member) ? 1 : 0;
  }

  async zrangebyscore(key, min, max, _limit, offset, count) {
    this.#check();
    const lo = min === "-inf" ? -Infinity : Number(min);
    const hi = max === "+inf" ? Infinity : Number(max);
    return [...this.#zset(key).entries()]
      .filter(([, s]) => s >= lo && s <= hi)
      .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
      .slice(offset ?? 0, (offset ?? 0) + (count ?? Infinity))
      .map(([m]) => m);
  }

  /** Outbox の ENQUEUE_SCRIPT（Lua）と同じことを、1 回の呼び出しの中でまとめて行う。 */
  async eval(script, _numKeys, ...args) {
    this.#check();
    if (script !== ENQUEUE_SCRIPT) throw new Error("unknown script");
    const [sent, jobs, due, expiry, field, json, now, maxSize, expiresAt] =
      args;
    if (this.strings.has(sent)) return "duplicate";
    const h = this.#hash(jobs);
    if (h.has(field)) {
      const z = this.#zset(due);
      if (!z.has(field)) z.set(field, Number(now));
      return "duplicate";
    }
    if (h.size >= Number(maxSize)) return "full";
    h.set(field, json);
    this.#zset(due).set(field, Number(now));
    this.#zset(expiry).set(field, Number(expiresAt));
    return "queued";
  }

  multi() {
    const ops = [];
    const chain = new Proxy(
      {},
      {
        get: (_target, name) => {
          if (name === "exec") {
            return async () => {
              this.#check();
              const out = [];
              for (const [op, args] of ops) {
                try {
                  out.push([null, await this[op](...args)]);
                } catch (err) {
                  out.push([err, null]);
                }
              }
              return out;
            };
          }
          return (...args) => {
            ops.push([name, args]);
            return chain;
          };
        },
      },
    );
    return chain;
  }
}
