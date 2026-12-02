import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { LIVE_SUB_ID, RelayWatcher } from "../lib/relay.mjs";
import { Cursor } from "../lib/state.mjs";
import {
  FakeRedis,
  FakeWebSocket,
  flush,
  signedEvent,
  silentLogger,
} from "./helpers.mjs";

const T0 = 1_800_000_000;

describe("RelayWatcher", () => {
  let clockMs;
  let events;
  let watcher;

  const create = (options = {}) => {
    watcher = new RelayWatcher({
      url: "ws://relay.test",
      filters: [{ kinds: [1, 4] }],
      onEvent: (ev, meta) => {
        events.push({ ev, meta });
      },
      logger: silentLogger,
      WebSocketImpl: FakeWebSocket,
      random: () => 0.5,
      now: () => clockMs,
      ...options,
    });
    return watcher;
  };

  const advance = async (ms) => {
    clockMs += ms;
    mock.timers.tick(ms);
    await flush();
  };

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
    FakeWebSocket.reset();
    clockMs = T0 * 1000;
    events = [];
  });

  afterEach(() => {
    watcher?.stop();
    mock.timers.reset();
  });

  it("接続が遅くても、開いてから REQ を送るので購読が消えない", async () => {
    create().start();
    const ws = FakeWebSocket.last;

    // nostr-tools 1.x では 1 秒で REQ が捨てられていた。5 秒待ってから開く。
    await advance(5000);
    assert.equal(ws.sent.length, 0);
    ws.open();
    await flush();

    const [req] = ws.reqs();
    assert.deepEqual(req, [
      "REQ",
      LIVE_SUB_ID,
      { kinds: [1, 4], since: T0 + 5 },
    ]);

    ws.receive(["EOSE", LIVE_SUB_ID]);
    const ev = signedEvent({ created_at: T0 + 6 });
    ws.receive(["EVENT", LIVE_SUB_ID, ev]);
    await flush();

    assert.equal(events.length, 1);
    assert.equal(events[0].ev.id, ev.id);
    assert.equal(watcher.status.subscribed, true);
    assert.equal(FakeWebSocket.instances.length, 1);
  });

  it("接続が開かなければタイムアウトしてバックオフ後に再接続する", async () => {
    create({ connectTimeoutMs: 10_000 }).start();
    await advance(10_000);
    assert.equal(FakeWebSocket.instances.length, 1);
    await advance(1000); // 1 回目のバックオフ
    assert.equal(FakeWebSocket.instances.length, 2);
  });

  it("EOSE が来なければ張り直す", async () => {
    create({ eoseTimeoutMs: 15_000 }).start();
    FakeWebSocket.last.open();
    await flush();
    await advance(15_000);
    await advance(1000);
    assert.equal(FakeWebSocket.instances.length, 2);
  });

  it("EOSE のあとイベントが来なければ張り直す", async () => {
    create({ idleTimeoutMs: 60_000 }).start();
    const ws = FakeWebSocket.last;
    ws.open();
    await flush();
    ws.receive(["EOSE", LIVE_SUB_ID]);

    await advance(59_000);
    ws.receive(["EVENT", LIVE_SUB_ID, signedEvent({ created_at: T0 })]);
    await advance(59_000);
    assert.equal(FakeWebSocket.instances.length, 1);

    await advance(1000);
    await advance(1000);
    assert.equal(FakeWebSocket.instances.length, 2);
  });

  it("失敗が続くとバックオフが伸び、上限回数で onGiveUp を呼ぶ", async () => {
    const giveUp = mock.fn();
    create({ maxFailures: 3, onGiveUp: giveUp }).start();

    FakeWebSocket.last.drop();
    await advance(999);
    assert.equal(FakeWebSocket.instances.length, 1);
    await advance(1);
    assert.equal(FakeWebSocket.instances.length, 2);

    FakeWebSocket.last.drop();
    await advance(1999);
    assert.equal(FakeWebSocket.instances.length, 2);
    await advance(1);
    assert.equal(FakeWebSocket.instances.length, 3);

    FakeWebSocket.last.drop();
    assert.equal(giveUp.mock.callCount(), 1);
  });

  it("再接続のあと、保存した cursor から since で取り直す", async () => {
    const cursor = new Cursor({
      redis: new FakeRedis(),
      overlapSec: 120,
      maxCatchupSec: 3600,
      now: () => clockMs,
      logger: silentLogger,
    });
    create({
      getSince: (nowSec) => cursor.getSince(nowSec),
      onCaughtUp: (sec) => cursor.mark(sec),
      onEvent: (ev, meta) => {
        events.push({ ev, meta });
        if (meta.caughtUp) cursor.mark(ev.created_at);
      },
    }).start();

    // 1 回目: cursor がまだないので取り直さない
    let ws = FakeWebSocket.last;
    ws.open();
    await flush();
    assert.equal(ws.reqs().length, 1);
    ws.receive(["EOSE", LIVE_SUB_ID]);
    await advance(30_000);
    ws.receive(["EVENT", LIVE_SUB_ID, signedEvent({ created_at: T0 + 10 })]);
    await flush();
    await cursor.flush();

    // 切断して 10 分後に戻ってくる
    ws.drop();
    await advance(570_000);
    ws = FakeWebSocket.last;
    assert.equal(FakeWebSocket.instances.length, 2);
    ws.open();
    await flush();

    const reqs = ws.reqs();
    assert.equal(reqs.length, 2);
    assert.deepEqual(reqs[1], [
      "REQ",
      "backfill-1",
      { kinds: [1, 4], since: T0 + 10 - 120, until: T0 + 600, limit: 500 },
    ]);

    const missed = signedEvent({ created_at: T0 + 300 });
    ws.receive(["EVENT", "backfill-1", missed]);
    ws.receive(["EOSE", "backfill-1"]);
    await flush();

    assert.ok(ws.sent.some((m) => m[0] === "CLOSE" && m[1] === "backfill-1"));
    const got = events.find((e) => e.ev.id === missed.id);
    assert.equal(got.meta.source, "backfill");
    assert.equal(watcher.status.caughtUp, true);
  });

  it("取り直しは 1 時間までに制限する", async () => {
    const redis = new FakeRedis();
    await redis.set("pusher:cursor", String(T0 - 86_400));
    const cursor = new Cursor({
      redis,
      now: () => clockMs,
      logger: silentLogger,
    });
    create({ getSince: (nowSec) => cursor.getSince(nowSec) }).start();
    const ws = FakeWebSocket.last;
    ws.open();
    await flush();
    assert.equal(ws.reqs()[1][2].since, T0 - 3600);
  });

  it("取り直しが limit 件で返ってきたら古い方へページングする", async () => {
    create({
      getSince: async () => T0 - 1000,
      backfillLimit: 2,
    }).start();
    const ws = FakeWebSocket.last;
    ws.open();
    await flush();

    ws.receive([
      "EVENT",
      "backfill-1",
      signedEvent({ created_at: T0 - 10, content: "a" }),
    ]);
    ws.receive([
      "EVENT",
      "backfill-1",
      signedEvent({ created_at: T0 - 20, content: "b" }),
    ]);
    ws.receive(["EOSE", "backfill-1"]);
    await flush();

    const page2 = ws.reqs().at(-1);
    assert.equal(page2[1], "backfill-2");
    assert.equal(page2[2].until, T0 - 20);
    assert.equal(page2[2].since, T0 - 1000);

    ws.receive(["EOSE", "backfill-2"]);
    await flush();
    assert.equal(watcher.status.caughtUp, true);
  });

  it("live と取り直しの両方に来た同じイベントは 1 回だけ渡す", async () => {
    create({ getSince: async () => T0 - 100 }).start();
    const ws = FakeWebSocket.last;
    ws.open();
    await flush();
    ws.receive(["EOSE", LIVE_SUB_ID]);

    const ev = signedEvent({ created_at: T0 });
    ws.receive(["EVENT", LIVE_SUB_ID, ev]);
    ws.receive(["EVENT", "backfill-1", ev]);
    await flush();
    assert.equal(events.length, 1);
  });

  it("署名が壊れたイベントや購読していない kind は渡さない", async () => {
    create().start();
    const ws = FakeWebSocket.last;
    ws.open();
    await flush();
    ws.receive(["EOSE", LIVE_SUB_ID]);

    const broken = { ...signedEvent({ created_at: T0 }), content: "changed" };
    ws.receive(["EVENT", LIVE_SUB_ID, broken]);
    ws.receive([
      "EVENT",
      LIVE_SUB_ID,
      signedEvent({ kind: 7, created_at: T0 }),
    ]);
    ws.receive(["EVENT", "unknown", signedEvent({ created_at: T0 })]);
    await flush();
    assert.equal(events.length, 0);
  });
});
