require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const { WebSocket } = require("ws");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const Ball = require("../src/models/Ball");
const Match = require("../src/models/Match");
const Prediction = require("../src/models/Prediction");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const {
  DEMO_MATCH_TEMPLATE,
  generateAndPersistNextBall,
} = require("../src/services/matchService");
const {
  scoreCompletedOver,
  scorePendingCompletedOvers,
  submitPrediction,
} = require("../src/services/predictionService");
const { MatchSimulatorService } = require("../src/services/simulatorService");
const { MatchWebSocketService } = require("../src/services/websocketService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

test("T20 2-innings lifecycle, target chase, completion stop, and prediction guards", async (t) => {
  await connectDB();
  await Promise.all([
    Ball.init(),
    Match.init(),
    Prediction.init(),
    SequenceCounter.init(),
    User.init(),
  ]);

  const createdMatchIds = [];
  const createdEmails = [];

  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fanEmail = `lc-fan-${crypto.randomUUID()}@example.com`;
  const fan2Email = `lc-fan2-${crypto.randomUUID()}@example.com`;
  const adminEmail = `lc-admin-${crypto.randomUUID()}@example.com`;
  createdEmails.push(fanEmail, fan2Email, adminEmail);

  const [fan1, fan2, admin] = await User.insertMany([
    { name: "Fan One", email: fanEmail, passwordHash, role: "fan" },
    { name: "Fan Two", email: fan2Email, passwordHash, role: "fan" },
    { name: "Admin User", email: adminEmail, passwordHash, role: "admin" },
  ]);
  const adminCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(admin._id)}`;

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseHttpUrl = `http://127.0.0.1:${server.address().port}`;

  async function newMatch(overrides = {}) {
    const id = `lc-${crypto.randomUUID().slice(0, 8)}`;
    createdMatchIds.push(id);
    await Match.create({
      ...DEMO_MATCH_TEMPLATE,
      matchId: id,
      title: `Lifecycle Test ${id}`,
      ...overrides,
    });
    return id;
  }

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const id of createdMatchIds) {
      await Promise.all([
        Ball.deleteMany({ matchId: id }),
        Match.deleteOne({ matchId: id }),
        Prediction.deleteMany({ matchId: id }),
        SequenceCounter.deleteOne({ _id: getCounterKey(id) }),
      ]);
    }
    await User.deleteMany({ email: { $in: createdEmails } });
    await mongoose.disconnect();
  });

  await t.test("10 wickets in both innings end match cleanly with no 3rd innings", async () => {
    const matchId = await newMatch();
    const sim = new MatchSimulatorService();
    const broadcasts = [];
    sim.setOnBallPersisted(({ ball, match }) => {
      broadcasts.push({ seq: ball.seq, innings: ball.innings, status: match.status });
    });

    // Innings 1: 10 wickets (all out for 0)
    for (let i = 0; i < 10; i++) {
      await sim.step(matchId, {
        outcomeGenerator: () => ({
          runs: 0,
          extras: 0,
          extraType: "none",
          wicket: true,
          wicketType: "bowled",
        }),
      });
    }

    const afterInn1 = await Match.findOne({ matchId }).lean();
    assert.equal(afterInn1.target, 1);
    assert.equal(afterInn1.firstInningsScore, 0);
    assert.equal(afterInn1.status, "live");

    // First delivery of innings 2 scores 0 and takes a wicket (still below target 1)
    const inn2Ball1 = await sim.step(matchId, {
      outcomeGenerator: () => ({
        runs: 0,
        extras: 0,
        extraType: "none",
        wicket: true,
        wicketType: "caught",
      }),
    });
    assert.equal(inn2Ball1.ball.innings, 2);
    assert.equal(inn2Ball1.match.battingTeam, "Australia");

    // Remaining 9 wickets complete innings 2 -> tie (0 vs 0) & completed!
    let finalResult;
    for (let i = 0; i < 9; i++) {
      finalResult = await sim.step(matchId, {
        outcomeGenerator: () => ({
          runs: 0,
          extras: 0,
          extraType: "none",
          wicket: true,
          wicketType: "lbw",
        }),
      });
    }

    assert.equal(finalResult.match.status, "completed");
    assert.equal(finalResult.match.result, "Match tied.");
    assert.equal(sim.getStatus(matchId).running, false);

    const countAtEnd = broadcasts.length;
    await assert.rejects(
      () =>
        generateAndPersistNextBall(matchId, () => ({
          runs: 4,
          extras: 0,
          extraType: "none",
          wicket: false,
        })),
      (err) => err.code === "MATCH_COMPLETED" && err.statusCode === 409,
    );
    assert.equal(broadcasts.length, countAtEnd);

    // Admin simulate API also refuses to restart or step a completed match.
    const startRes = await fetch(`${baseHttpUrl}/api/matches/${matchId}/simulate`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ action: "start" }),
    });
    assert.equal(startRes.status, 409);

    const stepRes = await fetch(`${baseHttpUrl}/api/matches/${matchId}/simulate`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ action: "step" }),
    });
    assert.equal(stepRes.status, 409);

    // Predictions are rejected on a completed match.
    await assert.rejects(
      () =>
        submitPrediction({
          matchId,
          user: { id: fan1._id.toString(), name: fan1.name },
          innings: 2,
          over: 10,
          bucket: "6-10",
        }),
      (err) => err.code === "MATCH_COMPLETED" && err.statusCode === 409,
    );
  });

  await t.test("innings 2 ends immediately when target is chased", async () => {
    const matchId = await newMatch({ maxOvers: 2 });

    // Innings 1: 12 legal singles = 12 runs (2.0 overs)
    for (let i = 0; i < 12; i++) {
      await generateAndPersistNextBall(matchId, () => ({
        runs: 1,
        extras: 0,
        extraType: "none",
        wicket: false,
      }));
    }

    const mid = await Match.findOne({ matchId }).lean();
    assert.equal(mid.target, 13);
    assert.equal(mid.status, "live");

    // Innings 2: 6, 6, 4 = 16 >= 13 in just 3 balls!
    await generateAndPersistNextBall(matchId, () => ({
      runs: 6,
      extras: 0,
      extraType: "none",
      wicket: false,
    }));
    await generateAndPersistNextBall(matchId, () => ({
      runs: 6,
      extras: 0,
      extraType: "none",
      wicket: false,
    }));
    const winning = await generateAndPersistNextBall(matchId, () => ({
      runs: 4,
      extras: 0,
      extraType: "none",
      wicket: false,
    }));

    assert.equal(winning.match.status, "completed");
    assert.equal(winning.match.currentInnings, 2);
    assert.equal(winning.match.result, "Australia won by 10 wickets.");
    assert.equal(winning.ball.seq, 15);
  });

  await t.test("legacy match past maxInnings is safely completed without deleting history", async () => {
    const matchId = await newMatch({ currentInnings: 7, status: "live" });
    await Ball.create({
      matchId,
      seq: 1,
      innings: 7,
      over: 0,
      ball: 1,
      batter: "Rohit Sharma",
      bowler: "Mitchell Starc",
      runs: 4,
      extras: 0,
      extraType: "none",
      wicket: false,
      wicketType: null,
      legalDelivery: true,
      totalRuns: 4,
    });

    await assert.rejects(
      () =>
        generateAndPersistNextBall(matchId, () => ({
          runs: 1,
          extras: 0,
          extraType: "none",
          wicket: false,
        })),
      (err) => err.code === "MATCH_COMPLETED",
    );

    const updated = await Match.findOne({ matchId }).lean();
    assert.equal(updated.status, "completed");
    // Historical ball is preserved!
    assert.equal(await Ball.countDocuments({ matchId }), 1);
  });

  await t.test("prediction bounds, no-ball locking, concurrent scoring, and restart sweep", async () => {
    const matchId = await newMatch();

    // Out-of-range innings & over rejected
    await assert.rejects(
      () =>
        submitPrediction({
          matchId,
          user: { id: fan1._id.toString(), name: fan1.name },
          innings: 3,
          over: 0,
          bucket: "0-5",
        }),
      (err) => err.code === "INVALID_INNINGS" && err.statusCode === 400,
    );
    await assert.rejects(
      () =>
        submitPrediction({
          matchId,
          user: { id: fan1._id.toString(), name: fan1.name },
          innings: 1,
          over: 20,
          bucket: "0-5",
        }),
      (err) => err.code === "INVALID_OVER" && err.statusCode === 400,
    );

    // Valid predictions before over 0 starts
    await submitPrediction({
      matchId,
      user: { id: fan1._id.toString(), name: fan1.name },
      innings: 1,
      over: 0,
      bucket: "6-10",
    });

    // No-ball as first delivery of over 0 locks prediction immediately!
    await generateAndPersistNextBall(matchId, () => ({
      runs: 1,
      extras: 1,
      extraType: "no-ball",
      wicket: false,
    }));

    await assert.rejects(
      () =>
        submitPrediction({
          matchId,
          user: { id: fan2._id.toString(), name: fan2.name },
          innings: 1,
          over: 0,
          bucket: "0-5",
        }),
      (err) => err.code === "OVER_LOCKED" && err.statusCode === 409,
    );

    // Complete over 0 with 6 legal 1-run balls -> total = 2(nb+1) + 6 = 8 ("6-10")
    for (let i = 0; i < 6; i++) {
      await generateAndPersistNextBall(matchId, () => ({
        runs: 1,
        extras: 0,
        extraType: "none",
        wicket: false,
      }));
    }

    // Concurrent scoring calls must award points EXACTLY ONCE.
    const results = await Promise.all([
      scoreCompletedOver(matchId, 1, 0),
      scoreCompletedOver(matchId, 1, 0),
      scoreCompletedOver(matchId, 1, 0),
    ]);
    assert.equal(
      results.reduce((sum, r) => sum + r.scoredCount, 0),
      1,
    );

    const pred = await Prediction.findOne({ matchId, userId: fan1._id }).lean();
    assert.equal(pred.scored, true);
    assert.equal(pred.actualRuns, 8);
    assert.equal(pred.actualBucket, "6-10");
    assert.equal(pred.pointsAwarded, 10);

    // Startup sweep finds nothing left to double-score.
    assert.equal(await scorePendingCompletedOvers(matchId), 0);
  });

  await t.test("WebSocket auxiliary events do not disturb ball seq tracking", async () => {
    const matchId = await newMatch();
    const httpServer = http.createServer(app);
    const wsService = new MatchWebSocketService();
    wsService.attach(httpServer);
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));

    const ws = new WebSocket(
      `ws://127.0.0.1:${httpServer.address().port}/ws?matchId=${matchId}&since=0`,
    );
    try {
      const received = [];
      ws.on("message", (data) => received.push(JSON.parse(data.toString())));
      await new Promise((resolve) => ws.once("open", resolve));

      // Wait until the server finishes the empty replay and marks this client live.
      const readyDeadline = Date.now() + 2000;
      while (Date.now() < readyDeadline) {
        const set = wsService.subscribers.get(matchId);
        const client = set ? Array.from(set)[0] : null;
        if (client && client.mode === "live") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      wsService.publishEvent(matchId, {
        type: "chat_message",
        matchId,
        message: { username: "Fan", message: "Nice shot!", createdAt: new Date().toISOString() },
      });
      wsService.publishEvent(matchId, {
        type: "leaderboard_updated",
        matchId,
        innings: 1,
        over: 0,
      });

      const stepRes = await generateAndPersistNextBall(matchId, () => ({
        runs: 4,
        extras: 0,
        extraType: "none",
        wicket: false,
      }));
      wsService.publishBall(stepRes.ball, stepRes.match);

      const msgDeadline = Date.now() + 2000;
      while (received.length < 3 && Date.now() < msgDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const ballMsgs = received.filter((m) => m.type === "ball");
      assert.equal(ballMsgs.length, 1);
      assert.equal(ballMsgs[0].seq, 1);
      assert.equal(received.filter((m) => m.type === "chat_message").length, 1);
      assert.equal(received.filter((m) => m.type === "leaderboard_updated").length, 1);
    } finally {
      ws.close();
      await wsService.close();
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});
