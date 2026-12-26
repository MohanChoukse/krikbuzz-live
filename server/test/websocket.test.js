require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const { after, before, test } = require("node:test");
const mongoose = require("mongoose");
const { WebSocket } = require("ws");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const Ball = require("../src/models/Ball");
const Match = require("../src/models/Match");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const { MatchSimulatorService } = require("../src/services/simulatorService");
const {
  CLOSE_CODE_GOING_AWAY,
  CLOSE_CODE_MATCH_NOT_FOUND,
  CLOSE_CODE_POLICY_VIOLATION,
  CLOSE_CODE_TRY_AGAIN_LATER,
  MatchWebSocketService,
  formatBallEvent,
} = require("../src/services/websocketService");

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBallRecord(matchId, seq, overrides = {}) {
  return {
    matchId,
    seq,
    innings: 1,
    over: Math.floor((seq - 1) / 6),
    ball: ((seq - 1) % 6) + 1,
    batter: "Virat Kohli",
    bowler: "Pat Cummins",
    runs: 1,
    extras: 0,
    extraType: "none",
    wicket: false,
    wicketType: null,
    legalDelivery: true,
    totalRuns: 1,
    timestamp: new Date("2026-12-23T01:00:00.000Z"),
    ...overrides,
  };
}

async function waitForCondition(predicate, timeoutMs = 2000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function openClient(url) {
  const ws = new WebSocket(url);
  const messages = [];
  let closeInfo = null;

  ws.on("message", (data) => {
    messages.push(JSON.parse(data.toString()));
  });

  const closed = new Promise((resolve) => {
    ws.on("close", (code, reason) => {
      closeInfo = { code, reason: reason.toString() };
      resolve(closeInfo);
    });
  });

  const opened = new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  return {
    ws,
    messages,
    opened,
    closed,
    getCloseInfo: () => closeInfo,
  };
}

async function closeClientGracefully(client) {
  if (
    client.ws.readyState === WebSocket.OPEN ||
    client.ws.readyState === WebSocket.CONNECTING
  ) {
    client.ws.close(1000, "test done");
    await client.closed;
  }
}

async function startServerWithWs(wsOptions = {}) {
  const server = http.createServer(app);
  const wsService = new MatchWebSocketService(wsOptions);
  wsService.attach(server);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseWsUrl = `ws://127.0.0.1:${port}/ws`;
  const baseHttpUrl = `http://127.0.0.1:${port}`;

  return {
    server,
    wsService,
    port,
    baseWsUrl,
    baseHttpUrl,
    async shutdown() {
      await wsService.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

let matchA;
let matchB;
let replayMatch;
const createdMatches = [];

before(async () => {
  await connectDB();
  await Promise.all([Ball.init(), Match.init(), SequenceCounter.init()]);

  matchA = `ws-a-${crypto.randomUUID().slice(0, 8)}`;
  matchB = `ws-b-${crypto.randomUUID().slice(0, 8)}`;
  replayMatch = `ws-rep-${crypto.randomUUID().slice(0, 8)}`;
  createdMatches.push(matchA, matchB, replayMatch);

  await Match.insertMany([
    { ...DEMO_MATCH_TEMPLATE, matchId: matchA, title: "WS Test Match A" },
    { ...DEMO_MATCH_TEMPLATE, matchId: matchB, title: "WS Test Match B" },
    { ...DEMO_MATCH_TEMPLATE, matchId: replayMatch, title: "WS Replay Match" },
  ]);

  // Seed sequences 100..103 on replayMatch for exact replay tests.
  await Ball.insertMany([
    makeBallRecord(replayMatch, 100),
    makeBallRecord(replayMatch, 101, { runs: 4, totalRuns: 4 }),
    makeBallRecord(replayMatch, 102, { runs: 0, extras: 1, extraType: "wide", legalDelivery: false, totalRuns: 1 }),
    makeBallRecord(replayMatch, 103, { runs: 6, totalRuns: 6 }),
  ]);
  await Match.updateOne({ matchId: replayMatch }, { $set: { lastSeq: 103 } });
});

after(async () => {
  for (const id of createdMatches) {
    await Ball.deleteMany({ matchId: id });
    await Match.deleteOne({ matchId: id });
    await SequenceCounter.deleteOne({ _id: getCounterKey(id) });
  }
  await mongoose.disconnect();
});

test("WebSocket validation, live broadcast, isolation, and simulator safety", async (t) => {
  const ctx = await startServerWithWs({ logger: { error: () => {} } });
  const sim = new MatchSimulatorService();
  sim.setOnBallPersisted(({ ball, match }) => {
    ctx.wsService.publishBall(ball, match);
  });

  t.after(async () => {
    sim.stopAll();
    sim.setOnBallPersisted(null);
    await ctx.shutdown();
  });

  await t.test("Express REST /api/health continues working on the same HTTP server", async () => {
    const res = await fetch(`${ctx.baseHttpUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  });

  await t.test("invalid matchId, invalid since, and missing match are rejected with proper close codes", async () => {
    const badMatch = openClient(`${ctx.baseWsUrl}?matchId=bad$id&since=0`);
    assert.equal((await badMatch.closed).code, CLOSE_CODE_POLICY_VIOLATION);

    const missingParam = openClient(`${ctx.baseWsUrl}?since=0`);
    assert.equal((await missingParam.closed).code, CLOSE_CODE_POLICY_VIOLATION);

    const negSince = openClient(`${ctx.baseWsUrl}?matchId=${matchA}&since=-5`);
    assert.equal((await negSince.closed).code, CLOSE_CODE_POLICY_VIOLATION);

    const textSince = openClient(`${ctx.baseWsUrl}?matchId=${matchA}&since=abc`);
    assert.equal((await textSince.closed).code, CLOSE_CODE_POLICY_VIOLATION);

    const floatSince = openClient(`${ctx.baseWsUrl}?matchId=${matchA}&since=1.5`);
    assert.equal((await floatSince.closed).code, CLOSE_CODE_POLICY_VIOLATION);

    const missingMatch = openClient(`${ctx.baseWsUrl}?matchId=no-such-match-xyz&since=0`);
    assert.equal((await missingMatch.closed).code, CLOSE_CODE_MATCH_NOT_FOUND);
  });

  await t.test("two clients receive identical live ball event and matchB stays isolated", async () => {
    const c1 = openClient(`${ctx.baseWsUrl}?matchId=${matchA}&since=0`);
    const c2 = openClient(`${ctx.baseWsUrl}?matchId=${matchA}&since=0`);
    const cB = openClient(`${ctx.baseWsUrl}?matchId=${matchB}&since=0`);

    await Promise.all([c1.opened, c2.opened, cB.opened]);
    await waitForCondition(() => ctx.wsService.getClientCount(matchA) === 2);
    await waitForCondition(() => ctx.wsService.getClientCount(matchB) === 1);

    const result = await sim.step(matchA, {
      outcomeGenerator: () => ({
        runs: 4,
        extras: 0,
        extraType: "none",
        wicket: false,
      }),
    });

    await waitForCondition(() => c1.messages.length === 1 && c2.messages.length === 1);

    assert.equal(c1.messages[0].type, "ball");
    assert.equal(c1.messages[0].seq, result.ball.seq);
    assert.equal(c1.messages[0].matchId, matchA);
    assert.equal(c1.messages[0].runs, 4);
    assert.equal(c1.messages[0].totalRuns, 4);
    assert.equal(c1.messages[0].legalDelivery, true);
    assert.equal(typeof c1.messages[0].timestamp, "string");
    assert.equal(c1.messages[0].matchSnapshot.score, 4);
    assert.deepEqual(c2.messages[0], c1.messages[0]);

    // Match B client must NOT receive match A's event.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(cB.messages.length, 0);

    // Failed MongoDB write (missing match) must never broadcast.
    const countBefore = c1.messages.length;
    await assert.rejects(() =>
      sim.step("missing-unpersisted-match", {
        outcomeGenerator: () => ({ runs: 6, extras: 0, extraType: "none", wicket: false }),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(c1.messages.length, countBefore);
    assert.equal(cB.messages.length, 0);

    await Promise.all([
      closeClientGracefully(c1),
      closeClientGracefully(c2),
      closeClientGracefully(cB),
    ]);

    // Disconnected clients must be cleaned up.
    await waitForCondition(() => ctx.wsService.getClientCount() === 0);
  });

  await t.test("WebSocket listener errors do not break the simulator", async () => {
    sim.setOnBallPersisted(() => {
      throw new Error("Simulated broadcast failure");
    });
    const res = await sim.step(matchA, {
      outcomeGenerator: () => ({ runs: 1, extras: 0, extraType: "none", wicket: false }),
    });
    assert.equal(res.ball.seq, 2);
  });

  await t.test("50 clients receive only new live balls in order and reconnect replay precedes live delivery", async () => {
    const latest = await Ball.findOne({ matchId: matchA }).sort({ seq: -1 }).select("seq").lean();
    const clients = Array.from(
      { length: 50 },
      () => openClient(`${ctx.baseWsUrl}?matchId=${matchA}&since=${latest.seq}`),
    );
    const testSim = new MatchSimulatorService();
    testSim.setOnBallPersisted(({ ball, match }) => {
      ctx.wsService.publishBall(ball, match);
    });

    try {
      await Promise.all(clients.map((client) => client.opened));
      await waitForCondition(() => ctx.wsService.getClientCount(matchA) === 50);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(clients.map((client) => client.messages.length), Array(50).fill(0));

      const expectedLiveSeqs = [];
      const broadcastLatenciesMs = [];
      for (let index = 0; index < 3; index += 1) {
        const result = await testSim.step(matchA, {
          outcomeGenerator: () => ({
            runs: index + 1,
            extras: 0,
            extraType: "none",
            wicket: false,
          }),
        });
        expectedLiveSeqs.push(result.ball.seq);
        await waitForCondition(() =>
          clients.every((client) => client.messages.length === expectedLiveSeqs.length),
        );
        for (const client of clients) {
          const event = client.messages[client.messages.length - 1];
          assert.equal(event.type, "ball");
          assert.equal(event.seq, result.ball.seq);
          broadcastLatenciesMs.push(Date.now() - Date.parse(event.timestamp));
        }
      }

      for (const client of clients) {
        const sequences = client.messages.map((event) => event.seq);
        assert.deepEqual(sequences, expectedLiveSeqs);
        assert.equal(new Set(sequences).size, sequences.length);
      }
      assert.ok(Math.max(...broadcastLatenciesMs) < 1000);

      const lastLiveSeq = expectedLiveSeqs[expectedLiveSeqs.length - 1];
      const reconnectClient = openClient(
        `${ctx.baseWsUrl}?matchId=${matchA}&since=${lastLiveSeq}`,
      );
      await reconnectClient.opened;
      await waitForCondition(() => ctx.wsService.getClientCount(matchA) === 51);

      const firstReconnectBall = await testSim.step(matchA, {
        outcomeGenerator: () => ({
          runs: 1,
          extras: 0,
          extraType: "none",
          wicket: false,
        }),
      });
      await waitForCondition(() => reconnectClient.messages.length === 1);
      assert.equal(reconnectClient.messages[0].seq, firstReconnectBall.ball.seq);
      await closeClientGracefully(reconnectClient);

      const missedBall = await testSim.step(matchA, {
        outcomeGenerator: () => ({
          runs: 2,
          extras: 0,
          extraType: "none",
          wicket: false,
        }),
      });
      const replayThenLive = openClient(
        `${ctx.baseWsUrl}?matchId=${matchA}&since=${firstReconnectBall.ball.seq}`,
      );
      await replayThenLive.opened;
      await waitForCondition(() => ctx.wsService.getClientCount(matchA) === 51);
      await waitForCondition(() => replayThenLive.messages.length === 1);
      assert.equal(replayThenLive.messages[0].seq, missedBall.ball.seq);
      assert.equal(replayThenLive.messages[0].matchSnapshot, undefined);

      const subsequentLiveBall = await testSim.step(matchA, {
        outcomeGenerator: () => ({
          runs: 3,
          extras: 0,
          extraType: "none",
          wicket: false,
        }),
      });
      await waitForCondition(() => replayThenLive.messages.length === 2);
      assert.deepEqual(
        replayThenLive.messages.map((event) => event.seq),
        [missedBall.ball.seq, subsequentLiveBall.ball.seq],
      );
      assert.ok(replayThenLive.messages[1].matchSnapshot);
      assert.equal(new Set(replayThenLive.messages.map((event) => event.seq)).size, 2);
      await closeClientGracefully(replayThenLive);
    } finally {
      await Promise.all(clients.map(closeClientGracefully));
      testSim.stopAll();
      testSim.setOnBallPersisted(null);
    }
  });
});

test("MongoDB replay, empty replay, ahead since, and server restart persistence", async () => {
  const ctx1 = await startServerWithWs();
  try {
    // Reconnect from 100 -> must replay 101, 102, 103 ascending.
    const client = openClient(`${ctx1.baseWsUrl}?matchId=${replayMatch}&since=100`);
    await client.opened;
    await waitForCondition(() => client.messages.length === 3);
    assert.deepEqual(
      client.messages.map((m) => m.seq),
      [101, 102, 103],
    );
    await closeClientGracefully(client);

    // Reconnect with no missing balls (since=103).
    const upToDate = openClient(`${ctx1.baseWsUrl}?matchId=${replayMatch}&since=103`);
    await upToDate.opened;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(upToDate.messages.length, 0);
    await closeClientGracefully(upToDate);

    // Reconnect with since > highWaterMark (since=150).
    const ahead = openClient(`${ctx1.baseWsUrl}?matchId=${replayMatch}&since=150`);
    await ahead.opened;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(ahead.messages.length, 0);
    await closeClientGracefully(ahead);
  } finally {
    await ctx1.shutdown();
  }

  // Simulate server restart: brand new HTTP + WebSocket server instance.
  const ctx2 = await startServerWithWs();
  try {
    const afterRestart = openClient(`${ctx2.baseWsUrl}?matchId=${replayMatch}&since=101`);
    await afterRestart.opened;
    await waitForCondition(() => afterRestart.messages.length === 2);
    assert.deepEqual(
      afterRestart.messages.map((m) => m.seq),
      [102, 103],
    );
    await closeClientGracefully(afterRestart);
  } finally {
    await ctx2.shutdown();
  }
});

test("heartbeat removes dead clients, slow clients do not block others, and shutdown is graceful", async () => {
  const ctx = await startServerWithWs({
    heartbeatIntervalMs: 80,
    maxBufferedAmountBytes: 1, // Force slow-client backpressure check on mock socket.
  });

  try {
    // 1. Slow client isolation using a controlled mock client entry.
    const healthy = openClient(`${ctx.baseWsUrl}?matchId=${matchA}&since=0`);
    await healthy.opened;
    await waitForCondition(() => ctx.wsService.getClientCount(matchA) === 1);

    let slowClosedCode = null;
    const mockSlowClient = {
      ws: {
        readyState: WebSocket.OPEN,
        bufferedAmount: 1024 * 1024 * 5,
        close(code) {
          slowClosedCode = code;
        },
        terminate() {},
        ping() {},
        send() {
          throw new Error("Should not send to slow client");
        },
      },
      matchId: matchA,
      since: 0,
      mode: "live",
      replayBuffer: [],
      lastSentSeq: 0,
      isAlive: true,
      bufferedOverflow: false,
    };
    ctx.wsService.addClient(mockSlowClient);
    // Temporarily raise limit just enough for healthy client's small JSON,
    // while mockSlowClient still has 5MB buffered.
    ctx.wsService.maxBufferedAmountBytes = 64 * 1024;

    ctx.wsService.publishBall(makeBallRecord(matchA, 10));
    await waitForCondition(() => healthy.messages.some((m) => m.seq === 10));
    assert.equal(slowClosedCode, CLOSE_CODE_TRY_AGAIN_LATER);
    assert.equal(ctx.wsService.getClientCount(matchA), 1);

    // 2. Heartbeat dead-client cleanup using a mock socket that never sends pong.
    let terminated = false;
    const deadClient = {
      ws: {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        ping() {},
        terminate() {
          terminated = true;
        },
        close() {},
      },
      matchId: matchA,
      since: 0,
      mode: "live",
      replayBuffer: [],
      lastSentSeq: 10,
      isAlive: false,
      bufferedOverflow: false,
    };
    ctx.wsService.addClient(deadClient);
    await waitForCondition(() => terminated === true, 1000);
    assert.equal(ctx.wsService.getClientCount(matchA), 1);

    // 3. Graceful shutdown sends 1001 Going Away to connected healthy client.
    await ctx.shutdown();
    const info = await healthy.closed;
    assert.equal(info.code, CLOSE_CODE_GOING_AWAY);
    assert.equal(ctx.wsService.getClientCount(), 0);
  } finally {
    await ctx.shutdown();
  }
});

test("race-condition replay guarantees exact ordering, zero gaps, and zero duplicates", async (t) => {
  await t.test("ball 104 arriving during replay after HWM 103 produces exact [101,102,103,104]", async () => {
    const replayGate = createDeferred();
    const replayStarted = createDeferred();
    const ctx = await startServerWithWs({
      matchExists: async () => true,
      getHighWaterMark: async () => 103,
      fetchMissedBalls: async () => {
        replayStarted.resolve();
        await replayGate.promise;
        return [
          makeBallRecord(replayMatch, 101),
          makeBallRecord(replayMatch, 102),
          makeBallRecord(replayMatch, 103),
        ];
      },
    });

    try {
      const client = openClient(`${ctx.baseWsUrl}?matchId=${replayMatch}&since=100`);
      await client.opened;
      await replayStarted.promise;

      // Ball 104 persisted and published while replay is in progress.
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 104));
      replayGate.resolve();

      await waitForCondition(() => client.messages.length === 4);
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.deepEqual(
        client.messages.map((m) => m.seq),
        [101, 102, 103, 104],
      );

      // Live delivery continues with 105.
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 105));
      await waitForCondition(() => client.messages.length === 5);
      assert.deepEqual(
        client.messages.map((m) => m.seq),
        [101, 102, 103, 104, 105],
      );

      await closeClientGracefully(client);
    } finally {
      await ctx.shutdown();
    }
  });

  await t.test("event arriving BEFORE highWaterMark capture (overlap in replay + buffer) is sent once", async () => {
    const hwmGate = createDeferred();
    const hwmStarted = createDeferred();
    const ctx = await startServerWithWs({
      matchExists: async () => true,
      getHighWaterMark: async () => {
        hwmStarted.resolve();
        await hwmGate.promise;
        return 104;
      },
      fetchMissedBalls: async () => [
        makeBallRecord(replayMatch, 101),
        makeBallRecord(replayMatch, 102),
        makeBallRecord(replayMatch, 103),
        makeBallRecord(replayMatch, 104),
      ],
    });

    try {
      const client = openClient(`${ctx.baseWsUrl}?matchId=${replayMatch}&since=100`);
      await client.opened;
      await hwmStarted.promise;

      // Publish 104 BEFORE HWM returns 104 (so 104 is in BOTH replay and buffer!).
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 104));
      hwmGate.resolve();

      await waitForCondition(() => client.messages.length === 4);
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.deepEqual(
        client.messages.map((m) => m.seq),
        [101, 102, 103, 104],
      );
      await closeClientGracefully(client);
    } finally {
      await ctx.shutdown();
    }
  });

  await t.test("multiple out-of-order events during replay plus duplicate 103 yield exact ascending sequence", async () => {
    const replayGate = createDeferred();
    const replayStarted = createDeferred();
    const ctx = await startServerWithWs({
      matchExists: async () => true,
      getHighWaterMark: async () => 103,
      fetchMissedBalls: async () => {
        replayStarted.resolve();
        await replayGate.promise;
        return [
          makeBallRecord(replayMatch, 101),
          makeBallRecord(replayMatch, 102),
          makeBallRecord(replayMatch, 103),
        ];
      },
    });

    try {
      const client = openClient(`${ctx.baseWsUrl}?matchId=${replayMatch}&since=100`);
      await client.opened;
      await replayStarted.promise;

      // Push duplicate 103 and out-of-order 106, 104, 105, 104.
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 103));
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 106));
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 104));
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 105));
      ctx.wsService.publishBall(makeBallRecord(replayMatch, 104));

      replayGate.resolve();

      await waitForCondition(() => client.messages.length === 6);
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.deepEqual(
        client.messages.map((m) => m.seq),
        [101, 102, 103, 104, 105, 106],
      );
      await closeClientGracefully(client);
    } finally {
      await ctx.shutdown();
    }
  });

  await t.test("client disconnecting mid-replay is cleaned up without errors", async () => {
    const replayGate = createDeferred();
    const replayStarted = createDeferred();
    const ctx = await startServerWithWs({
      matchExists: async () => true,
      getHighWaterMark: async () => 103,
      fetchMissedBalls: async () => {
        replayStarted.resolve();
        await replayGate.promise;
        return [
          makeBallRecord(replayMatch, 101),
          makeBallRecord(replayMatch, 102),
          makeBallRecord(replayMatch, 103),
        ];
      },
    });

    try {
      const client = openClient(`${ctx.baseWsUrl}?matchId=${replayMatch}&since=100`);
      await client.opened;
      await replayStarted.promise;

      await closeClientGracefully(client);
      await waitForCondition(() => ctx.wsService.getClientCount(replayMatch) === 0);

      // Release replay after disconnect; should finish silently.
      replayGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(ctx.wsService.getClientCount(replayMatch), 0);
      assert.equal(formatBallEvent(makeBallRecord(replayMatch, 1)).type, "ball");
    } finally {
      await ctx.shutdown();
    }
  });
});
