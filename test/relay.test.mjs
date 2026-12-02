import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { LIVE_SUB_ID, RelayWatcher } from "../lib/relay.mjs";
import { Cursor } from "../lib/state.mjs";
import {
  deferred,
  FakeRedis,
  FakeWebSocket,
  flush,
  recordingLogger,
  signedEvent,
  silentLogger,
} from "./helpers.mjs";

const T0 = 1_800_000_000;

describe("RelayWatcher", () => {
  let clockMs;
  let events;
  let watcher;

  const nowSec = () => Math.floor(clockMs / 1000);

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

  /** 本物の Cursor を FakeRedis につないだ構成。 */
  const withCursor = (redis, options = {}) => {
    const cursor = new Cursor({
      redis,
      overlapSec: 120,
      maxCatchupSec: 3600,
      now: () => clockMs,
      logger: silentLogger,
    });
    create({
      getSince: (s) => cursor.getSince(s),
      onWatermark: (sec) => cursor.mark(sec),
      ...options,
    });
    return cursor;
  };

  const advance = async (ms) => {
    clockMs += ms;
    mock.timers.tick(ms);
    await flush();
  };

  /** 開いて live の EOSE まで返す。 */
  const openAndSubscribe = async (ws = FakeWebSocket.last) => {
    ws.open();
    await flush();
    ws.receive(["EOSE", LIVE_SUB_ID]);
    await flush();
    return ws;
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

  describe("接続と購読", () => {
    it("接続が遅くても、開いてから REQ を送るので購読が消えない", async () => {
      create().start();
      const ws = FakeWebSocket.last;

      // nostr-tools 1.x では 1 秒で REQ が捨てられていた。5 秒待ってから開く。
      await advance(5000);
      assert.equal(ws.sent.length, 0);
      ws.open();
      await flush();

      assert.deepEqual(ws.reqs()[0], [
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
      assert.equal(watcher.status.healthy, true);
      assert.equal(FakeWebSocket.instances.length, 1);
    });

    it("接続が開かなければタイムアウトしてバックオフ後に再接続する", async () => {
      create({ connectTimeoutMs: 10_000 }).start();
      await advance(10_000);
      assert.equal(FakeWebSocket.instances.length, 1);
      await advance(1000);
      assert.equal(FakeWebSocket.instances.length, 2);
    });

    it("live の EOSE が来なければ張り直す", async () => {
      create({ eoseTimeoutMs: 15_000 }).start();
      FakeWebSocket.last.open();
      await flush();
      await advance(15_000);
      await advance(1000);
      assert.equal(FakeWebSocket.instances.length, 2);
    });

    it("検証済みで購読に合うイベントだけが idle を延ばす（重複 EOSE・不正なイベントは延ばさない）", async () => {
      create({ idleTimeoutMs: 60_000 }).start();
      const ws = await openAndSubscribe();

      await advance(30_000);
      ws.receive(["EOSE", LIVE_SUB_ID]);
      const broken = { ...signedEvent({ created_at: T0 }), content: "x" };
      ws.receive(["EVENT", LIVE_SUB_ID, broken]);
      ws.receive([
        "EVENT",
        LIVE_SUB_ID,
        signedEvent({ kind: 7, created_at: T0 }),
      ]);
      await advance(30_000);
      await advance(1000);
      assert.equal(FakeWebSocket.instances.length, 2);
    });

    it("正しいイベントが来ている間は張り直さない", async () => {
      create({ idleTimeoutMs: 60_000 }).start();
      const ws = await openAndSubscribe();
      for (let i = 0; i < 5; i += 1) {
        await advance(50_000);
        ws.receive(["EVENT", LIVE_SUB_ID, signedEvent({ created_at: T0 + i })]);
      }
      assert.equal(FakeWebSocket.instances.length, 1);
    });

    it("失敗回数は、live の EOSE と取り直しの完了がそろってからリセットする", async () => {
      const giveUp = mock.fn();
      create({
        maxFailures: 3,
        onGiveUp: giveUp,
        getSince: async () => T0 - 100,
      }).start();

      // EOSE は来るが取り直しが終わらないまま切れる、を繰り返す
      for (let i = 0; i < 2; i += 1) {
        await openAndSubscribe();
        FakeWebSocket.last.drop();
        await advance(10_000);
      }
      await openAndSubscribe();
      FakeWebSocket.last.drop();
      assert.equal(giveUp.mock.callCount(), 1);
    });

    it("失敗が続くとバックオフが伸びる", async () => {
      create().start();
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
    });

    it("NOTICE と CLOSED の中身はログに出さない", async () => {
      const logger = recordingLogger();
      create({ logger }).start();
      const ws = await openAndSubscribe();
      ws.receive(["NOTICE", "secret-notice-text"]);
      ws.receive(["CLOSED", LIVE_SUB_ID, "secret-closed-reason"]);
      await flush();
      const all = logger.lines.join("\n");
      assert.doesNotMatch(all, /secret/);
      assert.match(all, /reason=closed_by_relay/);
      assert.equal(watcher.stats.notices, 1);
    });
  });

  describe("取り直しと cursor", () => {
    it("再接続のあと、保存した cursor から since で取り直す", async () => {
      const redis = new FakeRedis();
      const cursor = withCursor(redis);
      watcher.start();

      // 1 回目: cursor がまだないので取り直さない
      let ws = await openAndSubscribe();
      assert.equal(ws.reqs().length, 1);
      await advance(30_000);
      ws.receive(["EVENT", LIVE_SUB_ID, signedEvent({ created_at: T0 + 10 })]);
      await flush();
      await cursor.flush();
      assert.equal(await redis.get("pusher:cursor"), String(T0 + 30));

      // 切断して 10 分後に戻ってくる
      ws.drop();
      await advance(570_000);
      ws = FakeWebSocket.last;
      assert.equal(FakeWebSocket.instances.length, 2);
      ws.open();
      await flush();

      assert.deepEqual(ws.reqs()[1], [
        "REQ",
        "bf-1",
        { kinds: [1, 4], since: T0 + 30 - 120, until: T0 + 600, limit: 500 },
      ]);

      const missed = signedEvent({ created_at: T0 + 300 });
      ws.receive(["EVENT", "bf-1", missed]);
      ws.receive(["EOSE", "bf-1"]);
      ws.receive(["EOSE", LIVE_SUB_ID]);
      await flush();

      assert.ok(ws.sent.some((m) => m[0] === "CLOSE" && m[1] === "bf-1"));
      assert.equal(
        events.find((e) => e.ev.id === missed.id).meta.source,
        "backfill",
      );
      assert.equal(watcher.status.healthy, true);
    });

    it("取り直しは 1 時間までに制限する", async () => {
      const redis = new FakeRedis();
      await redis.set("pusher:cursor", String(T0 - 86_400));
      withCursor(redis);
      watcher.start();
      const ws = FakeWebSocket.last;
      ws.open();
      await flush();
      assert.equal(ws.reqs()[1][2].since, T0 - 3600);
    });

    it("cursor が読めないときは初回扱いにせず、読めるようになってから取り直す", async () => {
      const redis = new FakeRedis();
      await redis.set("pusher:cursor", String(T0 - 600));
      redis.down = true;
      const cursor = withCursor(redis);
      watcher.start();

      let ws = FakeWebSocket.last;
      ws.open();
      await flush();
      ws.receive(["EOSE", LIVE_SUB_ID]);
      ws.receive(["EVENT", LIVE_SUB_ID, signedEvent({ created_at: T0 })]);
      await flush();
      // 取り直しなしで追い付いた扱いにはしない
      assert.equal(watcher.status.caughtUp, false);
      assert.equal(FakeWebSocket.instances.length, 1);
      await advance(1000);
      assert.equal(FakeWebSocket.instances.length, 2);
      await cursor.flush();
      redis.down = false;
      assert.equal(await redis.get("pusher:cursor"), String(T0 - 600));

      // Redis が戻ったら、保存してあった時刻から取り直す
      ws = FakeWebSocket.last;
      ws.open();
      await flush();
      assert.equal(ws.reqs()[1][2].since, T0 - 600 - 120);
    });

    it("処理に失敗したイベントは cursor を越えさせず、張り直して再処理する", async () => {
      const redis = new FakeRedis();
      await redis.set("pusher:cursor", String(T0 - 60));
      let failing = true;
      const cursor = withCursor(redis, {
        onEvent: async (ev) => {
          if (failing)
            throw Object.assign(new Error("x"), { code: "ECONNREFUSED" });
          events.push({ ev });
        },
      });
      watcher.start();

      let ws = FakeWebSocket.last;
      ws.open();
      await flush();
      ws.receive(["EOSE", "bf-1"]);
      ws.receive(["EOSE", LIVE_SUB_ID]);
      await flush();
      assert.equal(watcher.status.healthy, true);

      await advance(20_000);
      const ev = signedEvent({ created_at: T0 + 15 });
      ws.receive(["EVENT", LIVE_SUB_ID, ev]);
      await flush();
      await cursor.flush();
      // 失敗したイベントより前で止まっている
      assert.ok(Number(await redis.get("pusher:cursor")) <= T0 + 14);

      failing = false;
      await advance(1000);
      ws = FakeWebSocket.last;
      assert.equal(FakeWebSocket.instances.length, 2);
      ws.open();
      await flush();
      const [, subId, filter] = ws.reqs()[1];
      assert.ok(filter.since <= ev.created_at);
      ws.receive(["EVENT", subId, ev]);
      ws.receive(["EOSE", subId]);
      await flush();
      assert.equal(events.filter((e) => e.ev.id === ev.id).length, 1);
    });

    it("EOSE のあと処理が終わる前に止まっても、cursor は未処理のイベントを越えない", async () => {
      const redis = new FakeRedis();
      await redis.set("pusher:cursor", String(T0 - 60));
      const gate = deferred();
      const cursor = withCursor(redis, {
        onEvent: async () => {
          await gate.promise;
        },
      });
      watcher.start();
      const ws = FakeWebSocket.last;
      ws.open();
      await flush();
      ws.receive(["EVENT", "bf-1", signedEvent({ created_at: T0 - 30 })]);
      ws.receive(["EOSE", "bf-1"]);
      ws.receive(["EOSE", LIVE_SUB_ID]);
      await flush();

      assert.equal(watcher.status.caughtUp, false);
      watcher.stop();
      await cursor.flush();
      assert.equal(await redis.get("pusher:cursor"), String(T0 - 60));
      gate.resolve();
    });

    it("ページは処理が終わってから次を取り、limit 件なら古い方へページングする", async () => {
      const gate = deferred();
      create({
        getSince: async () => T0 - 1000,
        backfillLimit: 2,
        onEvent: async (ev) => {
          await gate.promise;
          events.push({ ev });
        },
      }).start();
      const ws = FakeWebSocket.last;
      ws.open();
      await flush();

      ws.receive(["EVENT", "bf-1", signedEvent({ created_at: T0 - 10 })]);
      ws.receive(["EVENT", "bf-1", signedEvent({ created_at: T0 - 20 })]);
      ws.receive(["EOSE", "bf-1"]);
      await flush();
      assert.equal(ws.reqs().length, 2); // まだ次のページを取らない

      gate.resolve();
      await flush();
      const page2 = ws.reqs().at(-1);
      assert.equal(page2[1], "bf-2");
      assert.equal(page2[2].until, T0 - 20);

      ws.receive(["EOSE", "bf-2"]);
      await flush();
      assert.equal(watcher.status.caughtUp, true);
    });

    it("1 ページ全部が同じ秒なら、その秒を kind ごとに取り、残りは 1 秒前から取る", async () => {
      const logger = recordingLogger();
      const gaps = [];
      create({
        getSince: async () => T0 - 100,
        backfillLimit: 2,
        logger,
        onGap: (gap) => gaps.push(gap),
      }).start();
      const ws = FakeWebSocket.last;
      ws.open();
      await flush();

      ws.receive([
        "EVENT",
        "bf-1",
        signedEvent({ created_at: T0, content: "a" }),
      ]);
      ws.receive([
        "EVENT",
        "bf-1",
        signedEvent({ created_at: T0, content: "b" }),
      ]);
      ws.receive(["EOSE", "bf-1"]);
      await flush();

      // kind 4 の同じ秒 → kind 1 の同じ秒 → 残りの範囲、の順に取る
      const filters = () =>
        ws
          .reqs()
          .slice(1)
          .map((r) => r[2]);
      assert.deepEqual(filters()[1], {
        kinds: [4],
        since: T0,
        until: T0,
        limit: 2,
      });
      ws.receive(["EOSE", "bf-2"]);
      await flush();
      assert.deepEqual(filters()[2], {
        kinds: [1],
        since: T0,
        until: T0,
        limit: 2,
      });
      // kind 1 だけでも飽和した
      ws.receive([
        "EVENT",
        "bf-3",
        signedEvent({ created_at: T0, content: "a" }),
      ]);
      ws.receive([
        "EVENT",
        "bf-3",
        signedEvent({ created_at: T0, content: "c" }),
      ]);
      ws.receive(["EOSE", "bf-3"]);
      await flush();
      assert.equal(watcher.stats.saturated, 1);
      assert.deepEqual(gaps, [
        { reason: "saturated", since: T0, until: T0, kinds: [1] },
      ]);
      assert.match(logger.lines.join("\n"), /backfill_second_saturated/);
      assert.deepEqual(filters()[3], {
        kinds: [1, 4],
        since: T0 - 100,
        until: T0 - 1,
        limit: 2,
      });
      ws.receive(["EOSE", "bf-4"]);
      await flush();
      assert.equal(watcher.status.caughtUp, true);
      assert.equal(events.length, 3);
    });

    it("ページ数の上限で打ち切ったらログに残す", async () => {
      const logger = recordingLogger();
      const gaps = [];
      create({
        onGap: (gap) => gaps.push(gap),
        getSince: async () => T0 - 1000,
        backfillLimit: 1,
        maxBackfillPages: 2,
        logger,
      }).start();
      const ws = FakeWebSocket.last;
      ws.open();
      await flush();
      for (const [sub, at] of [
        ["bf-1", T0 - 10],
        ["bf-2", T0 - 20],
      ]) {
        ws.receive(["EVENT", sub, signedEvent({ created_at: at })]);
        ws.receive(["EOSE", sub]);
        await flush();
      }
      assert.equal(watcher.stats.truncated, 1);
      assert.equal(gaps[0].reason, "truncated");
      assert.match(logger.lines.join("\n"), /backfill_truncated/);
    });

    it("live と取り直しの両方に来た同じイベントは 1 回だけ処理する", async () => {
      create({ getSince: async () => T0 - 100 }).start();
      const ws = await openAndSubscribe();
      const ev = signedEvent({ created_at: T0 });
      ws.receive(["EVENT", LIVE_SUB_ID, ev]);
      ws.receive(["EVENT", "bf-1", ev]);
      await flush();
      assert.equal(events.length, 1);
    });

    it("受信側の列があふれたら、watermark を保ったまま張り直す（件数）", async () => {
      const marks = [];
      const gate = deferred();
      create({
        concurrency: 1,
        maxQueue: 3,
        onWatermark: (sec) => marks.push(sec),
        onEvent: async () => {
          await gate.promise;
        },
      }).start();
      const ws = await openAndSubscribe();
      await advance(10_000);
      const markBefore = marks.at(-1);
      for (let i = 0; i < 5; i += 1) {
        ws.receive([
          "EVENT",
          LIVE_SUB_ID,
          signedEvent({ created_at: T0 + 5, content: `e${i}` }),
        ]);
      }
      await flush();
      // 1 件処理中 + 3 件待ちで満杯。5 件目で張り直す
      assert.equal(watcher.stats.overflow, 1);
      assert.ok(marks.at(-1) <= Math.max(markBefore, T0 + 4));
      await advance(1000);
      assert.equal(FakeWebSocket.instances.length, 2);
      gate.resolve();
    });

    it("受信側の列があふれたら張り直す（バイト数）", async () => {
      const gate = deferred();
      create({
        concurrency: 1,
        maxQueueBytes: 2000,
        onEvent: async () => {
          await gate.promise;
        },
      }).start();
      const ws = await openAndSubscribe();
      for (let i = 0; i < 4; i += 1) {
        ws.receive([
          "EVENT",
          LIVE_SUB_ID,
          signedEvent({ created_at: T0, content: "x".repeat(600) + i }),
        ]);
      }
      await flush();
      assert.equal(watcher.stats.overflow, 1);
      gate.resolve();
    });

    it("watermark は処理中のイベントの手前で止まる", async () => {
      const marks = [];
      const gate = deferred();
      create({
        onWatermark: (s) => marks.push(s),
        onEvent: async (ev) => {
          if (ev.content === "slow") await gate.promise;
        },
      }).start();
      const ws = await openAndSubscribe();
      await advance(10_000);
      ws.receive([
        "EVENT",
        LIVE_SUB_ID,
        signedEvent({ created_at: T0 + 5, content: "slow" }),
      ]);
      ws.receive(["EVENT", LIVE_SUB_ID, signedEvent({ created_at: T0 + 8 })]);
      await flush();
      assert.equal(marks.at(-1), T0 + 4);
      gate.resolve();
      await flush();
      assert.equal(marks.at(-1), nowSec());
    });
  });
});
