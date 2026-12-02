import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { errorCode, errorSummary } from "../lib/log.mjs";
import { createCheckEnabled, Cursor } from "../lib/state.mjs";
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
  it("保存されていなければ取り直さない（初回）", async () => {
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

  it("未来の時刻や古い値で cursor を動かさない", async () => {
    const redis = new FakeRedis();
    const cursor = cursorWith(redis);
    cursor.mark(NOW - 10);
    cursor.mark(NOW + 99_999);
    cursor.mark(NOW - 500);
    await cursor.flush();
    assert.equal(await redis.get("pusher:cursor"), String(NOW));
  });

  it("Redis が読めないときは例外を投げる（初回扱いにしない）", async () => {
    const redis = new FakeRedis();
    redis.down = true;
    await assert.rejects(cursorWith(redis).getSince(NOW));
  });

  it("壊れた値なら上限いっぱいまで取り直す", async () => {
    const redis = new FakeRedis();
    await redis.set("pusher:cursor", "garbage");
    assert.equal(await cursorWith(redis).getSince(NOW), NOW - 3600);
  });

  it("書けなくても例外にせず、次の flush で書く", async () => {
    const redis = new FakeRedis();
    const cursor = cursorWith(redis);
    cursor.mark(NOW - 5);
    redis.down = true;
    await cursor.flush();
    redis.down = false;
    await cursor.flush();
    assert.equal(await redis.get("pusher:cursor"), String(NOW - 5));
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

  it("Redis が読めないときは例外を投げる（オフ扱いにしない）", async () => {
    const redis = new FakeRedis();
    redis.down = true;
    await assert.rejects(createCheckEnabled({ redis })("a", 1));
  });
});

describe("log", () => {
  it("errorCode は固定の形のコードだけを返す", () => {
    assert.equal(errorCode({ code: "ECONNREFUSED" }), "ECONNREFUSED");
    assert.equal(errorCode({ code: "has space<script>" }), "error");
    assert.equal(errorCode(new Error("secret")), "error");
  });

  it("errorSummary はメッセージを含めない", () => {
    let err;
    try {
      JSON.parse("{secret-input");
    } catch (e) {
      err = e;
    }
    const out = errorSummary(err);
    assert.match(out, /^name=SyntaxError code=error at=/);
    assert.doesNotMatch(out, /secret/);
  });
});
