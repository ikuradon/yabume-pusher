import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { NtfyPublisher, truncateUtf8 } from "../lib/ntfy.mjs";
import { silentLogger } from "./helpers.mjs";

const body = {
  topic: "npub1test",
  title: "Reply from: npub1sender",
  message: "hello",
  tags: [],
  actions: [],
};

const setup = (responses, options = {}) => {
  let clock = 0;
  const post = mock.fn(async () => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { status: next };
  });
  const sleep = mock.fn(async (ms) => {
    clock += ms;
  });
  const publisher = new NtfyPublisher({
    url: "http://ntfy.test/",
    token: "secret",
    post,
    sleep,
    now: () => clock,
    logger: silentLogger,
    ...options,
  });
  return { publisher, post, sleep };
};

describe("NtfyPublisher", () => {
  it("429 はバックオフして再送する", async () => {
    const { publisher, post, sleep } = setup([429, 429, 200]);
    assert.equal(await publisher.publish(body, "ev1"), "ok");
    assert.equal(post.mock.callCount(), 3);
    assert.deepEqual(
      sleep.mock.calls.map((c) => c.arguments[0]),
      [1000, 2000],
    );
    assert.deepEqual(publisher.stats, {
      ok: 1,
      retried: 2,
      shrunk: 0,
      dropped: 0,
    });
    const [, payload, headers] = post.mock.calls[0].arguments;
    assert.deepEqual(payload, body);
    assert.equal(headers.Authorization, "Bearer secret");
  });

  it("ネットワークエラーと 5xx も再送する", async () => {
    const err = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const { publisher, post } = setup([err, 502, 200]);
    assert.equal(await publisher.publish(body, "ev1"), "ok");
    assert.equal(post.mock.callCount(), 3);
  });

  it("413 は本文を縮めて 1 回だけ送り直す", async () => {
    const { publisher, post, sleep } = setup([413, 200], {
      maxMessageBytes: 100,
    });
    const long = { ...body, message: "あ".repeat(1000) };
    assert.equal(await publisher.publish(long, "ev1"), "ok");
    const retried = post.mock.calls[1].arguments[1];
    assert.ok(Buffer.byteLength(retried.message) <= 100);
    assert.ok(retried.message.endsWith("…"));
    assert.equal(sleep.mock.callCount(), 0);
    assert.equal(publisher.stats.shrunk, 1);
  });

  it("縮めても 413 なら捨てる", async () => {
    const { publisher, post } = setup([413, 413]);
    assert.equal(await publisher.publish(body, "ev1"), "dropped");
    assert.equal(post.mock.callCount(), 2);
  });

  it("403 は再送しない", async () => {
    const { publisher, post } = setup([403]);
    assert.equal(await publisher.publish(body, "ev1"), "dropped");
    assert.equal(post.mock.callCount(), 1);
    assert.equal(publisher.stats.dropped, 1);
  });

  it("最初の送信から maxAgeMs を超えたら再送をやめる", async () => {
    const { publisher, post } = setup(Array(100).fill(429), {
      maxAgeMs: 10_000,
    });
    assert.equal(await publisher.publish(body, "ev1"), "dropped");
    // 1s + 2s + 5s = 8s のあと、次の 10s 待ちで上限を超える
    assert.equal(post.mock.callCount(), 4);
  });
});

describe("truncateUtf8", () => {
  it("上限以下ならそのまま返す", () => {
    assert.equal(truncateUtf8("abc", 10), "abc");
  });

  it("マルチバイト文字の途中で切らない", () => {
    const out = truncateUtf8("😀😀😀😀", 10);
    assert.equal(out, "😀…");
  });
});
