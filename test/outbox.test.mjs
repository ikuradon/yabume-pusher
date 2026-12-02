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

  it("Retry-After があればそれより早くは送らない（待ちは 1 秒ずつ）", async () => {
    await outbox.enqueue(job());
    const post = statuses([{ status: 429, retryAfter: "30" }, 200]);
    const w = worker(post);
    assert.equal(await drain(w), 1000);
    assert.equal(
      redis.zsets.get(DUE_KEY).get(`ev0:${"a".repeat(64)}`),
      clock + 30_000,
    );
    clock += 29_000;
    assert.equal(await drain(w), 1000);
    assert.equal(post.mock.callCount(), 1);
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

  it("縮めても 413 なら捨てる。400 は再送しない", async () => {
    await outbox.enqueue(job(1));
    await outbox.enqueue(job(2));
    // ev1 が 413 → 縮めて 413 で捨てる、ev2 は 400 で捨てる
    const post = statuses([413, 413, 400]);
    const w = worker(post, { concurrency: 1 });
    await drain(w);
    assert.equal(post.mock.callCount(), 3);
    assert.equal(w.stats.dropped, 2);
    assert.equal(await outbox.size(), 0);
  });

  it("403 は 2 回まで再送し、3 回目の 403 で捨てる", async () => {
    await outbox.enqueue(job(1));
    await outbox.enqueue(job(2));
    const post = statuses([403, 200, 403, 403]);
    const w = worker(post, { concurrency: 1 });
    for (let i = 0; i < 10 && (await outbox.size()) > 0; i += 1) {
      clock += await drain(w);
    }
    assert.equal(w.stats.ok, 1);
    assert.equal(w.stats.dropped, 1);
    assert.equal(post.mock.callCount(), 4);
  });

  it("再送を続けても期限（maxAgeMs）を過ぎたら捨てる", async () => {
    outbox = new Outbox({ redis, maxAgeMs: 10_000, now: () => clock });
    await outbox.enqueue(job());
    const w = worker(statuses(Array(20).fill(503)));
    for (let i = 0; i < 200 && (await outbox.size()) > 0; i += 1) {
      const delay = await drain(w);
      clock += delay;
    }
    assert.equal(await outbox.size(), 0);
    assert.equal(w.stats.expired, 1);
    assert.ok(clock - T0 * 1000 <= 10_000);
  });

  it("期限を過ぎた job は POST の直前に捨てる（2 時間前の job を送らない）", async () => {
    await outbox.enqueue(job(1));
    // 送れないまま 2 時間たった（lease も切れている）
    clock += 2 * 3_600_000;
    const post = statuses([200]);
    const w = worker(post, { purgeBatch: 1, purgeMaxBatches: 0 });
    await drain(w);
    assert.equal(post.mock.callCount(), 0);
    assert.equal(await outbox.size(), 0);
    assert.equal(w.stats.expired, 1);
  });

  it("古いイベントの job は、積んだ時刻ではなく created_at から 1 時間で期限切れ", async () => {
    await outbox.enqueue(job(0, { createdAt: T0 - 3500 }));
    clock += 101_000;
    const post = statuses([200]);
    await drain(worker(post));
    assert.equal(post.mock.callCount(), 0);
  });

  it("長い Retry-After で全体が止まっている間も期限切れを掃除し、待ちは 1 秒以下に丸める", async () => {
    await outbox.enqueue(job(1));
    await outbox.enqueue(job(2, { createdAt: T0 - 3590 }));
    const post = statuses([{ status: 429, retryAfter: "86400" }]);
    const w = worker(post, { concurrency: 1 });
    // job 1 は 1 日待っても期限（1 時間）までに送れないので、その場で捨てる
    assert.equal(await drain(w), 1000);
    assert.equal(w.stats.expired, 1);
    assert.equal(post.mock.callCount(), 1);
    // 全体の停止も期限（1 時間）までに丸められ、その間に job 2 の期限（10 秒後）が来たら捨てる
    clock += 11_000;
    assert.equal(await w.runOnce(), 1000);
    assert.equal(await outbox.size(), 0);
    assert.equal(w.stats.expired, 2);
    assert.equal(post.mock.callCount(), 1);
    clock += 3_600_000;
    assert.equal(await w.runOnce(), 500);
  });

  it("5 万件の滞留も、期限切れならレート制限を待たずにすぐ片付く", async () => {
    outbox = new Outbox({ redis, maxSize: 60_000, now: () => clock });
    for (let i = 0; i < 50_000; i += 1) await outbox.enqueue(job(i));
    clock += 3_600_001;
    const post = statuses([]);
    const w = worker(post, { ratePerSec: 10 });
    await w.runOnce();
    await w.idle();
    assert.equal(await outbox.size(), 0);
    assert.equal(post.mock.callCount(), 0);
    assert.equal(w.stats.expired, 50_000);
    assert.equal(redis.zsets.get(DUE_KEY).size, 0);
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

  it("enqueue は原子的: 送信済みを積み直さず、同時に積んでも上限を超えない", async () => {
    outbox = new Outbox({ redis, maxSize: 5, now: () => clock });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => outbox.enqueue(job(i))),
    );
    assert.equal(results.filter((r) => r.value === "queued").length, 5);
    assert.equal(
      results.filter((r) => r.reason instanceof OutboxFullError).length,
      5,
    );
    assert.equal(await outbox.size(), 5);

    // 送信が終わった（complete）あとに同じ通知を積もうとしても積まない
    const [taken] = await outbox.takeDue(1, 60_000);
    await outbox.complete(taken.field);
    assert.equal(await outbox.enqueue(job(0)), "duplicate");
    assert.equal(await outbox.size(), 4);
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
