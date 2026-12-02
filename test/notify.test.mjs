import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { finishEvent, nip19 } from "nostr-tools";
import { createEventHandler, uniqueReceivers } from "../lib/notify.mjs";
import { Outbox } from "../lib/outbox.mjs";
import {
  FakeRedis,
  newKey,
  pubkeyOf,
  recordingLogger,
  signedEvent,
} from "./helpers.mjs";

const NOW = 1_800_000_000;
const A = pubkeyOf(newKey());
const B = pubkeyOf(newKey());
const C = pubkeyOf(newKey());
// bolt11 ライブラリで作った 21 sat の請求書（テスト用の鍵で署名）
const BOLT11 =
  "lnbc210n1p45n5sqpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdqz0qxqrrsscqpfrqlj9yl4upjkchl6ddj8sp8zdhyhcpan42ya757mnu5m8rw4q764x9cue8nnply8py2gpjgtl2rrf92e7ahs5f565s22j3zxh4qx4ccpfnwavf";

const setup = (overrides = {}) => {
  const redis = new FakeRedis();
  const outbox = new Outbox({ redis, now: () => NOW * 1000 });
  const enqueue = mock.fn((job) => outbox.enqueue(job));
  const onQueued = mock.fn();
  const logger = recordingLogger();
  const stats = {};
  const handle = createEventHandler({
    checkEnabled: async () => true,
    enqueue,
    onQueued,
    publicRelayUrl: "wss://yabu.me/",
    now: () => NOW * 1000,
    logger,
    stats,
    ...overrides,
  });
  const topics = () => enqueue.mock.calls.map((c) => c.arguments[0].body.topic);
  return { handle, enqueue, onQueued, logger, stats, topics, redis, outbox };
};

describe("uniqueReceivers", () => {
  it("重複と不正な p タグを除き、順番を保つ", () => {
    assert.deepEqual(
      uniqueReceivers([
        ["p", A],
        ["e", B],
        ["p", A.toUpperCase()],
        ["p", "nothex"],
        ["p"],
        "garbage",
        ["p", B],
      ]),
      [A, B],
    );
  });
});

describe("createEventHandler", () => {
  it("重複した p タグがあっても、後ろの宛先に送る（return バグの修正）", async () => {
    const { handle, topics, onQueued } = setup();
    const ev = signedEvent({
      created_at: NOW,
      tags: [
        ["p", A],
        ["p", A],
        ["p", B],
        ["p", C],
      ],
    });
    await handle(ev);
    assert.deepEqual(
      topics(),
      [A, B, C].map((h) => nip19.npubEncode(h)),
    );
    assert.equal(onQueued.mock.callCount(), 1);
  });

  it("宛先が多くても全員を送信待ちに積む", async () => {
    const receivers = Array.from({ length: 300 }, () => pubkeyOf(newKey()));
    const { handle, outbox, stats } = setup();
    await handle(
      signedEvent({ created_at: NOW, tags: receivers.map((r) => ["p", r]) }),
    );
    assert.equal(await outbox.size(), 300);
    assert.equal(stats.queued, 300);
  });

  it("同じイベントが 2 回来ても、同じ宛先には 1 回だけ積む", async () => {
    const { handle, outbox, stats } = setup();
    const ev = signedEvent({ created_at: NOW, tags: [["p", A]] });
    await handle(ev);
    await handle(ev);
    assert.equal(await outbox.size(), 1);
    assert.equal(stats.duplicate, 1);
  });

  it("通知を切っている人には送らない", async () => {
    const { handle, topics } = setup({
      checkEnabled: async (hex) => hex !== A,
    });
    await handle(
      signedEvent({
        created_at: NOW,
        tags: [
          ["p", A],
          ["p", B],
        ],
      }),
    );
    assert.deepEqual(topics(), [nip19.npubEncode(B)]);
  });

  it("設定や列が読めないときは例外を投げる（オフ扱いにしない）", async () => {
    const ev = signedEvent({ created_at: NOW, tags: [["p", A]] });
    const { handle } = setup({
      checkEnabled: async () => {
        throw Object.assign(new Error("down"), { code: "ECONNREFUSED" });
      },
    });
    await assert.rejects(handle(ev));

    const broken = setup();
    broken.redis.down = true;
    await assert.rejects(broken.handle(ev));
  });

  it("1 時間より古いものは積まない", async () => {
    const { handle, enqueue, stats } = setup();
    await handle(signedEvent({ created_at: NOW - 3601, tags: [["p", B]] }));
    assert.equal(enqueue.mock.callCount(), 0);
    assert.equal(stats.tooOld, 1);
  });

  it("ログには件数とイベント ID だけを出す", async () => {
    const { handle, logger } = setup();
    const ev = signedEvent({
      created_at: NOW,
      content: "ひみつの本文",
      tags: [["p", A]],
    });
    await handle(ev);
    const all = logger.lines.join("\n");
    assert.match(all, new RegExp(`id=${ev.id}`));
    assert.doesNotMatch(all, /ひみつの本文/);
    assert.doesNotMatch(all, /npub1/);
    assert.ok(!all.includes(A));
    assert.ok(!all.includes(ev.pubkey));
  });

  it("DM は本文を出さずに送る", async () => {
    const { handle, enqueue } = setup();
    await handle(
      signedEvent({ kind: 4, created_at: NOW, content: "x", tags: [["p", A]] }),
    );
    assert.equal(enqueue.mock.calls[0].arguments[0].body.message, "Encrypted");
  });

  it("不正な Zap は固定の理由コードだけをログに出し、入力の一部を出さない", async () => {
    const cases = [
      [[["p", A]], "zap_no_bolt11"],
      [
        [
          ["bolt11", "lnbc-secret-bolt11"],
          ["p", A],
        ],
        "zap_bad_bolt11",
      ],
      [[["p", "secret-not-hex"]], "zap_bad_p"],
    ];
    for (const [tags, reason] of cases) {
      const { handle, enqueue, logger } = setup();
      await handle(signedEvent({ kind: 9735, created_at: NOW, tags }));
      assert.equal(enqueue.mock.callCount(), 0);
      const all = logger.lines.join("\n");
      assert.match(all, new RegExp(`reason=${reason}$`));
      assert.doesNotMatch(all, /secret/);
    }
  });

  it("description の JSON が壊れていても、その中身をログに出さない", async () => {
    const { handle, enqueue, logger } = setup();
    await handle(
      signedEvent({
        kind: 9735,
        created_at: NOW,
        tags: [
          ["p", A],
          ["bolt11", BOLT11],
          ["description", '{"secret-input": '],
        ],
      }),
    );
    assert.equal(enqueue.mock.callCount(), 0);
    const all = logger.lines.join("\n");
    assert.match(all, /reason=zap_bad_description_json$/);
    assert.doesNotMatch(all, /secret/);
  });

  it("正しい Zap は額・メッセージ・送った人を通知する", async () => {
    const zapper = newKey();
    const request = finishEvent(
      { kind: 9734, content: "thanks", tags: [["p", A]], created_at: NOW },
      zapper,
    );
    const { handle, enqueue } = setup();
    await handle(
      signedEvent({
        kind: 9735,
        created_at: NOW,
        tags: [
          ["p", A],
          ["bolt11", BOLT11],
          ["description", JSON.stringify(request)],
        ],
      }),
    );
    const { body } = enqueue.mock.calls[0].arguments[0];
    assert.equal(
      body.title,
      `Zap⚡ from: ${nip19.npubEncode(pubkeyOf(zapper))}`,
    );
    assert.equal(body.message, "amount: 21\nmessage: thanks");
  });
});
