import { finishEvent, generatePrivateKey, getPublicKey } from "nostr-tools";

export const flush = async (times = 5) => {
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

export class FakeRedis {
  store = new Map();

  async get(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  }

  async set(key, value, ...args) {
    if (args.includes("NX") && this.store.has(key)) return null;
    this.store.set(key, value);
    return "OK";
  }
}
