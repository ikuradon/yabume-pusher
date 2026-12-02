import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createCheckEnabled,
  createDeliveryClaim,
  Cursor,
} from "../lib/state.mjs";
import { FakeRedis, silentLogger } from "./helpers.mjs";

const NOW = 1_800_000_000;

const cursorWith = (redis) =>
  new Cursor({
    redis,
    overlapSec: 120,
    maxCatchupSec: 3600,
    now: () => NOW * 1000,
    logger: silentLogger,
  });

describe("Cursor", () => {
  it("保存されていなければ取り直さない", async () => {
    assert.equal(await cursorWith(new FakeRedis()).getSince(NOW), null);
  });

  it("保存した値から overlap 分さかのぼり、1 時間で頭打ちにする", async () => {
    const redis = new FakeRedis();
    const cursor = cursorWith(redis);
    cursor.mark(NOW - 600);
    await cursor.flush();
    assert.equal(await redis.get("pusher:cursor"), String(NOW - 600));
    assert.equal(await cursorWith(redis).getSince(NOW), NOW - 720);

    await redis.set("pusher:cursor", String(NOW - 86_400));
    assert.equal(await cursorWith(redis).getSince(NOW), NOW - 3600);
  });

  it("未来の created_at や古い値で cursor を動かさない", async () => {
    const redis = new FakeRedis();
    const cursor = cursorWith(redis);
    cursor.mark(NOW - 10);
    cursor.mark(NOW + 99_999);
    cursor.mark(NOW - 500);
    await cursor.flush();
    assert.equal(await redis.get("pusher:cursor"), String(NOW));
  });

  it("Redis が読めなければ取り直さない", async () => {
    const redis = {
      get: async () => {
        throw new Error("down");
      },
    };
    assert.equal(await cursorWith(redis).getSince(NOW), null);
  });
});

describe("createDeliveryClaim", () => {
  it("同じイベントと宛先は 1 回目だけ true", async () => {
    const claim = createDeliveryClaim({ redis: new FakeRedis() });
    assert.equal(await claim("ev", "a"), true);
    assert.equal(await claim("ev", "a"), false);
    assert.equal(await claim("ev", "b"), true);
  });

  it("Redis が使えなければ送る側に倒す", async () => {
    const claim = createDeliveryClaim({
      redis: {
        set: async () => {
          throw new Error("down");
        },
      },
      logger: silentLogger,
    });
    assert.equal(await claim("ev", "a"), true);
  });
});

describe("createCheckEnabled", () => {
  it("キーがなければ kind 1 だけオン", async () => {
    const redis = new FakeRedis();
    await redis.set("push-a-4", "1");
    await redis.set("push-b-1", "0");
    const check = createCheckEnabled({ redis });
    assert.equal(await check("a", 1), true);
    assert.equal(await check("a", 4), true);
    assert.equal(await check("a", 9735), false);
    assert.equal(await check("b", 1), false);
  });
});
