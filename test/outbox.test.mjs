import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { parseRetryAfter, truncateUtf8 } from "../lib/ntfy.mjs";
import {
  DELAYED_PREFIX,
  DUE_KEY,
  JOBS_KEY,
  Outbox,
  OutboxFullError,
  OutboxWorker,
} from "../lib/outbox.mjs";
import { FakeRedis, recordingLogger, silentLogger } from "./helpers.mjs";

const T0 = 1_800_000_000;

const job = (i = 0, extra = {}) => ({
  eventId: `ev${i}`,
  receiverHex: "a".repeat(64),
  createdAt: T0,
  body: {
    topic: "npub1test",
    title: "Reply from: npub1sender",
    message: "hello",
    tags: [],
    actions: [],
  },
  ...extra,
});

describe("Outbox と OutboxWorker", () => {
  let clock;
  let redis;
  let outbox;

  const worker = (post, options = {}) =>
    new OutboxWorker({
      outbox,
      post,
      logger: silentLogger,
      now: () => clock,
      random: () => 0.5,
      ...options,
    });

  /** due のものがなくなるまで送る（時間は進めない）。 */
  const drain = async (w) => {
    for (let i = 0; i < 1000; i += 1) {
      const delay = await w.runOnce();
      await w.idle();
      if (delay > 0) return delay;
    }
    throw new Error("drain did not settle");
  };

  const statuses = (list) =>
    mock.fn(async () => {
      const next = list.shift();
      if (next instanceof Error) throw next;
      return typeof next === "object" ? next : { status: next };
    });

  beforeEach(() => {
    clock = T0 * 1000;
    redis = new FakeRedis();
    outbox = new Outbox({ redis, now: () => clock });
  });

  it("送信に成功したときだけ sent を付ける", async () => {
    assert.equal(await outbox.enqueue(job()), "queued");
    assert.equal(await outbox.enqueue(job()), "duplicate");
    const key = `pusher:sent:ev0:${"a".repeat(64)}`;
    assert.equal(await redis.get(key), null);

    const post = statuses([200]);
    await drain(worker(post));
    assert.equal(await redis.get(key), "1");
    assert.equal(await outbox.size(), 0);
    assert.equal(await outbox.enqueue(job()), "duplicate");
  });

  it("再起動しても送信待ちは残り、新しい worker が送る", async () => {
    await outbox.enqueue(job(1));
    await outbox.enqueue(job(2));
    // 1 つ目の worker は ntfy が落ちていて送れないまま終わる
    const down = Object.assign(new Error("x"), { code: "ECONNREFUSED" });
    await drain(worker(statuses([down, down])));
    assert.equal(await outbox.size(), 2);

    // 再起動後（再送の時刻を過ぎてから）
    clock += 10_000;
    const post = statuses([200, 200]);
    await drain(worker(post));
    assert.equal(post.mock.callCount(), 2);
    assert.equal(await outbox.size(), 0);
  });

  it("送っている途中で落ちても、lease が切れたらもう一度送る（重複は許す）", async () => {
    await outbox.enqueue(job());
    const taken = await outbox.takeDue(10, 60_000);
    assert.equal(taken.length, 1);
    assert.equal((await outbox.takeDue(10, 60_000)).length, 0);
    clock += 60_001;
    assert.equal((await outbox.takeDue(10, 60_000)).length, 1);
  });

  it("429 は全体を止め、ジッター付きのバックオフで再送する", async () => {
    await outbox.enqueue(job(1));
    await outbox.enqueue(job(2));
    const post = statuses([429, 200, 200]);
    const w = worker(post, { concurrency: 1 });
    const pause = await drain(w);
    assert.equal(post.mock.callCount(), 1);
    assert.equal(w.stats.rateLimited, 1);
    // random 0.5 → ジッターの係数 1.0 → 1 回目は 1000ms
    assert.equal(pause, 1000);
    assert.equal(
      redis.zsets.get(DUE_KEY).get(`ev1:${"a".repeat(64)}`),
      clock + 1000,
    );

    clock += 1000;
    await drain(w);
    assert.equal(post.mock.callCount(), 3);
    assert.equal(await outbox.size(), 0);
  });

  it("Retry-After があればそれより早くは送らない", async () => {
    await outbox.enqueue(job());
    const w = worker(statuses([{ status: 429, retryAfter: "30" }, 200]));
    assert.equal(await drain(w), 30_000);
    clock += 29_000;
    assert.equal(await drain(w), 1000);
    clock += 1000;
    await drain(w);
    assert.equal(w.stats.ok, 1);
  });

  it("ネットワークエラーと 5xx も再送する", async () => {
    await outbox.enqueue(job());
    const err = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    const post = statuses([err, 502, 200]);
    const w = worker(post);
    await drain(w);
    clock += 1000;
    await drain(w);
    clock += 2000;
    await drain(w);
    assert.equal(post.mock.callCount(), 3);
    assert.equal(w.stats.ok, 1);
  });

  it("413 は本文を縮めて 1 回だけ送り直す", async () => {
    await outbox.enqueue(
      job(0, { body: { ...job().body, message: "あ".repeat(1000) } }),
    );
    const post = statuses([413, 200]);
    const w = worker(post, { maxMessageBytes: 100 });
    await drain(w);
    const retried = post.mock.calls[1].arguments[0];
    assert.ok(Buffer.byteLength(retried.message) <= 100);
    assert.equal(w.stats.shrunk, 1);
    assert.equal(w.stats.ok, 1);
  });

  it("縮めても 413 なら捨てる。403 は再送しない", async () => {
    await outbox.enqueue(job(1));
    await outbox.enqueue(job(2));
    // ev1 が 413 → 縮めて 413 で捨てる、ev2 は 403 で捨てる
    const post = statuses([413, 413, 403]);
    const w = worker(post, { concurrency: 1 });
    await drain(w);
    assert.equal(post.mock.callCount(), 3);
    assert.equal(w.stats.dropped, 2);
    assert.equal(await outbox.size(), 0);
  });

  it("積んでから maxAgeMs を過ぎるものは捨てる", async () => {
    await outbox.enqueue(job());
    const w = worker(statuses(Array(20).fill(503)), { maxAgeMs: 10_000 });
    for (let i = 0; i < 200 && (await outbox.size()) > 0; i += 1) {
      const delay = await drain(w);
      clock += delay;
    }
    assert.equal(await outbox.size(), 0);
    assert.equal(w.stats.dropped, 1);
  });

  it("5 分より古いイベントの通知には (遅れて通知) を付ける", async () => {
    await outbox.enqueue(job(0, { createdAt: T0 - 301 }));
    await outbox.enqueue(job(1, { createdAt: T0 - 10 }));
    const post = statuses([200, 200]);
    await drain(worker(post));
    const titles = post.mock.calls.map((c) => c.arguments[0].title);
    assert.ok(titles[0].startsWith(DELAYED_PREFIX));
    assert.ok(!titles[1].startsWith(DELAYED_PREFIX));
  });

  it("宛先が多くても並列数と送信レートを超えない", async () => {
    for (let i = 0; i < 200; i += 1) await outbox.enqueue(job(i));
    let active = 0;
    let peak = 0;
    const post = mock.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setImmediate(r));
      active -= 1;
      return { status: 200 };
    });
    const w = worker(post, { concurrency: 4, ratePerSec: 10 });
    // 時間を進めないうちはバケツの 10 件だけ
    const wait = await drain(w);
    assert.equal(post.mock.callCount(), 10);
    assert.ok(wait > 0);
    assert.ok(peak <= 4);
    // 1 秒で 10 件ずつ
    clock += 1000;
    await drain(w);
    assert.equal(post.mock.callCount(), 20);
  });

  it("列が上限を超えたら積まずに例外を投げる", async () => {
    outbox = new Outbox({ redis, maxSize: 2, now: () => clock });
    await outbox.enqueue(job(1));
    await outbox.enqueue(job(2));
    await assert.rejects(outbox.enqueue(job(3)), OutboxFullError);
  });

  it("Redis が使えないときは積めずに例外を投げる", async () => {
    redis.down = true;
    await assert.rejects(outbox.enqueue(job()));
  });

  it("送信は成功したが sent を書けなかったときは、lease 後にもう一度送る", async () => {
    await outbox.enqueue(job());
    const logger = recordingLogger();
    const post = mock.fn(async () => {
      redis.down = true;
      return { status: 200 };
    });
    const w = worker(post, { logger });
    await w.runOnce();
    await w.idle();
    assert.match(logger.lines.join("\n"), /update_failed/);
    redis.down = false;
    clock += 60_001;
    const post2 = statuses([200]);
    await drain(worker(post2));
    assert.equal(post2.mock.callCount(), 1);
  });

  it("壊れた job は取り除く", async () => {
    redis.hashes.set(JOBS_KEY, new Map([["broken", "{not json"]]));
    redis.zsets.set(DUE_KEY, new Map([["broken", 0]]));
    assert.deepEqual(await outbox.takeDue(10, 1000), []);
    assert.equal(await outbox.size(), 0);
  });
});

describe("ntfy の補助関数", () => {
  it("truncateUtf8 はマルチバイト文字の途中で切らない", () => {
    assert.equal(truncateUtf8("abc", 10), "abc");
    assert.equal(truncateUtf8("😀😀😀😀", 10), "😀…");
  });

  it("parseRetryAfter は秒数と HTTP 日付を読む", () => {
    assert.equal(parseRetryAfter("5"), 5000);
    assert.equal(parseRetryAfter("Thu, 01 Jan 1970 00:00:10 GMT", 4000), 6000);
    assert.equal(parseRetryAfter("soon"), null);
    assert.equal(parseRetryAfter(undefined), null);
  });
});
