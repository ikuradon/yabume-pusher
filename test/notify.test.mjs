import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { nip19 } from "nostr-tools";
import {
  createEventHandler,
  DELAYED_PREFIX,
  uniqueReceivers,
} from "../lib/notify.mjs";
import { createDeliveryClaim } from "../lib/state.mjs";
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

const setup = (overrides = {}) => {
  const publish = mock.fn(async () => "ok");
  const logger = recordingLogger();
  const stats = {};
  const handle = createEventHandler({
    checkEnabled: async () => true,
    claimDelivery: createDeliveryClaim({ redis: new FakeRedis() }),
    publish,
    publicRelayUrl: "wss://yabu.me/",
    now: () => NOW * 1000,
    logger,
    stats,
    ...overrides,
  });
  const topics = () => publish.mock.calls.map((c) => c.arguments[0].topic);
  return { handle, publish, logger, stats, topics };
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
        ["p", B],
      ]),
      [A, B],
    );
  });
});

describe("createEventHandler", () => {
  it("重複した p タグがあっても、後ろの宛先に送る（return バグの修正）", async () => {
    const { handle, topics } = setup();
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
  });

  it("同じイベントが 2 回来ても、同じ宛先には 1 回だけ送る", async () => {
    const { handle, publish, stats } = setup();
    const ev = signedEvent({ created_at: NOW, tags: [["p", A]] });
    await handle(ev);
    await handle(ev);
    assert.equal(publish.mock.callCount(), 1);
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

  it("5 分より古いものには (遅れて通知) を付け、1 時間より古いものは送らない", async () => {
    const { handle, publish, stats } = setup();
    await handle(signedEvent({ created_at: NOW - 600, tags: [["p", A]] }));
    await handle(signedEvent({ created_at: NOW - 3601, tags: [["p", B]] }));
    assert.equal(publish.mock.callCount(), 1);
    const { title } = publish.mock.calls[0].arguments[0];
    assert.ok(title.startsWith(DELAYED_PREFIX));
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
    const { handle, publish } = setup();
    await handle(
      signedEvent({ kind: 4, created_at: NOW, content: "x", tags: [["p", A]] }),
    );
    assert.equal(publish.mock.calls[0].arguments[0].message, "Encrypted");
  });

  it("壊れた Zap はスキップしてログに理由だけ出す", async () => {
    const { handle, publish, logger, stats } = setup();
    await handle(
      signedEvent({ kind: 9735, created_at: NOW, tags: [["p", A]] }),
    );
    assert.equal(publish.mock.callCount(), 0);
    assert.equal(stats.invalid, 1);
    assert.match(logger.lines.join("\n"), /bolt11/);
  });
});
