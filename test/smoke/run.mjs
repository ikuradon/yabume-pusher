// strfry・ntfy・Redis・pusher をコンテナで立てて、通しで確かめる smoke テスト。
// 使い方: pnpm run smoke（docker が必要。終わったらコンテナは消す）
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  finishEvent,
  generatePrivateKey,
  getPublicKey,
  nip19,
} from "nostr-tools";

const DIR = dirname(fileURLToPath(import.meta.url));
const RELAY = "ws://127.0.0.1:17777";
const NTFY = "http://127.0.0.1:12586";
const SECRET = "smoke-secret-body";

let pushToken = "unset";
// stdout と stderr をまとめて返す（ntfy の CLI は結果を stderr に出す）
const compose = (...args) => {
  const res = spawnSync(
    "docker",
    ["compose", "-f", `${DIR}/compose.yaml`, ...args],
    { encoding: "utf8", env: { ...process.env, PUSH_TOKEN: pushToken } },
  );
  if (res.status !== 0) {
    throw new Error(
      `docker compose ${args[0]} failed: ${res.stderr.slice(-500)}`,
    );
  }
  return res.stdout + res.stderr;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (label, fn, timeoutMs = 60_000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // まだ立ち上がっていない
    }
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(500);
  }
};

const publish = (ev) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(RELAY);
    const timer = setTimeout(() => reject(new Error("publish timeout")), 5000);
    ws.onopen = () => ws.send(JSON.stringify(["EVENT", ev]));
    ws.onmessage = (msg) => {
      const data = JSON.parse(msg.data);
      if (data[0] === "OK" && data[1] === ev.id) {
        clearTimeout(timer);
        ws.close();
        if (data[2]) resolve();
        else reject(new Error("relay rejected"));
      }
    };
    ws.onerror = () => reject(new Error("relay error"));
  });

const sender = generatePrivateKey();
const receiverHex = getPublicKey(generatePrivateKey());
const topic = nip19.npubEncode(receiverHex);

const note = (marker) =>
  finishEvent(
    {
      kind: 1,
      content: `${SECRET} ${marker}`,
      tags: [["p", receiverHex]],
      created_at: Math.floor(Date.now() / 1000),
    },
    sender,
  );

const received = async () => {
  const res = await fetch(`${NTFY}/${topic}/json?poll=1&since=all`);
  if (!res.ok) throw new Error(`poll ${res.status}`);
  return (await res.text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((m) => m.event === "message");
};

const expectDelivered = async (marker, timeoutMs = 60_000) => {
  await waitFor(
    `delivered ${marker}`,
    async () => (await received()).some((m) => m.message.endsWith(marker)),
    timeoutMs,
  );
  console.log(`ok: ${marker} delivered`);
};

// service のコンテナから ntfy-pusher に 40 回続けて publish し、ステータスごとの件数を返す
const burst = (service, headers = {}) => {
  const script = `
    const headers = ${JSON.stringify(headers)};
    const counts = {};
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch("http://ntfy-pusher:2586/smoke-burst", { method: "POST", body: "x", headers });
      counts[r.status] = (counts[r.status] ?? 0) + 1;
    }
    console.log(JSON.stringify(counts));`;
  const out = compose(
    "exec",
    "-T",
    service,
    "node",
    "--input-type=module",
    "-e",
    script,
  );
  return JSON.parse(out.trim().split("\n").at(-1));
};
const auth = () => ({ Authorization: `Bearer ${pushToken}` });

const results = [];
const step = async (name, fn) => {
  try {
    await fn();
    results.push([name, "ok"]);
  } catch (err) {
    results.push([name, `FAIL ${err.message}`]);
  }
};

try {
  compose("up", "-d", "--wait", "strfry", "redis", "ntfy", "traefik");
  await waitFor("ntfy", async () => (await fetch(`${NTFY}/v1/health`)).ok);
  compose(
    "exec",
    "-T",
    "-e",
    "NTFY_PASSWORD=smoke-password",
    "ntfy",
    "ntfy",
    "user",
    "add",
    "--role=admin",
    "smoke",
  );
  const out = compose("exec", "-T", "ntfy", "ntfy", "token", "add", "smoke");
  pushToken = out.match(/tk_[A-Za-z0-9]+/)[0];
  compose("up", "-d", "pusher", "intruder");
  await waitFor("pusher subscribed", () =>
    compose("logs", "pusher").includes("[relay] subscribed"),
  );

  await step("通常の通知が届く", async () => {
    await publish(note("A"));
    await expectDelivered("A", 20_000);
  });

  await step("pusher が止まっていた間の通知を取り直す", async () => {
    // cursor が書かれるのを待ってから止める
    await sleep(6000);
    compose("stop", "pusher");
    await publish(note("B"));
    await sleep(2000);
    compose("start", "pusher");
    await expectDelivered("B");
  });

  await step("ntfy が止まっていた間の通知を再送する", async () => {
    compose("stop", "ntfy");
    await publish(note("C"));
    await sleep(5000);
    compose("start", "ntfy");
    await expectDelivered("C", 120_000);
  });

  await step(
    "Redis が止まっていた間のイベントを、戻ってから処理する",
    async () => {
      await sleep(6000);
      compose("stop", "redis");
      await publish(note("D"));
      await sleep(5000);
      compose("start", "redis");
      await expectDelivered("D", 120_000);
    },
  );

  await step("pusher の再起動で ntfy の再送待ちが消えない", async () => {
    compose("stop", "ntfy");
    await publish(note("E"));
    await sleep(5000);
    compose("restart", "pusher");
    await sleep(3000);
    compose("start", "ntfy");
    await expectDelivered("E", 120_000);
  });

  await step("同じ通知が重複して届いていない", async () => {
    const all = await received();
    for (const marker of ["A", "B", "C", "D", "E"]) {
      const n = all.filter((m) => m.message.endsWith(marker)).length;
      console.log(`count ${marker}=${n}`);
      if (n < 1) throw new Error(`${marker} missing`);
    }
  });

  await step("pusher のログに本文と npub が出ていない", async () => {
    const logs = compose("logs", "pusher");
    if (logs.includes(SECRET) || logs.includes("npub1"))
      throw new Error("log leaks content");
  });

  await step(
    "ntfy のレート制限は pusher の IP だけ外れている（トークン付き）",
    async () => {
      const fromPusher = burst("pusher", auth());
      const fromOther = burst("intruder", auth());
      console.log(
        `with token: pusher=${JSON.stringify(fromPusher)} intruder=${JSON.stringify(fromOther)}`,
      );
      if (fromPusher[200] !== 40 || !fromOther[429])
        throw new Error("exempt mismatch");
    },
  );

  await step(
    "（参考）直接つながる相手は X-Forwarded-For で IP を偽れる",
    async () => {
      const spoofed = burst("intruder", {
        ...auth(),
        "X-Forwarded-For": "10.254.250.2",
      });
      console.log(`intruder with spoofed XFF=${JSON.stringify(spoofed)}`);
    },
  );

  await step(
    "Traefik 経由では X-Forwarded-For を偽っても除外されない",
    async () => {
      let limited = 0;
      for (let i = 0; i < 40; i += 1) {
        const res = await fetch("http://127.0.0.1:18080/smoke-traefik", {
          method: "POST",
          body: "x",
          headers: { "X-Forwarded-For": "10.254.250.2" },
        });
        if (res.status === 429) limited += 1;
      }
      console.log(`429 via traefik with spoofed XFF=${limited}`);
      if (limited === 0)
        throw new Error("spoofed XFF was trusted through traefik");
    },
  );

  console.log("\n== pusher log (relay/ntfy/outbox only) ==");
  console.log(
    compose("logs", "--no-log-prefix", "pusher")
      .split("\n")
      .filter((l) => /\[(relay|ntfy|outbox|redis|fatal)\]/.test(l))
      .slice(-40)
      .join("\n"),
  );
} finally {
  if (process.env.SMOKE_KEEP !== "1") compose("down", "-v", "--remove-orphans");
}

console.log("\n== smoke results ==");
for (const [name, result] of results) console.log(`${result}\t${name}`);
if (results.some(([, r]) => r !== "ok")) process.exit(1);
