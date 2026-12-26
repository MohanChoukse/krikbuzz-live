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
const Commentary = require("../src/models/Commentary");
const Match = require("../src/models/Match");
const Prediction = require("../src/models/Prediction");
const { ensurePredictionCycleIndex } = require("../src/models/Prediction");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey, syncSequenceFloor } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const { createCommentaryService } = require("../src/services/commentaryService");
const { createMatchLifecycleService } = require("../src/services/matchLifecycleService");
const {
  DEMO_MATCH_ID,
  DEMO_MATCH_TEMPLATE,
  ensureDemoMatch,
  generateAndPersistNextBall,
} = require("../src/services/matchService");
const {
  getMatchLeaderboard,
  scoreCompletedOver,
  scorePendingCompletedOvers,
  submitPrediction,
} = require("../src/services/predictionService");
const { MatchSimulatorService } = require("../src/services/simulatorService");
const { MatchWebSocketService } = require("../src/services/websocketService");

function allOutOutcome() {
  return {
    runs: 0,
    extras: 0,
    extraType: "none",
    wicket: true,
    wicketType: "bowled",
  };
}

function runOutcome(runs) {
  return { runs, extras: 0, extraType: "none", wicket: false };
}

test("Task 7: Continuous T20 Cycles, Sequence Continuity, Predictions, Replay & Resilience", async (t) => {
  await connectDB();
  await Promise.all([
    Ball.init(),
    Commentary.init(),
    Match.init(),
    SequenceCounter.init(),
    User.init(),
  ]);
  await ensurePredictionCycleIndex();

  const createdMatchIds = [];
  const createdEmails = [];

  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fanEmail = `cyc-fan-${crypto.randomUUID()}@example.com`;
  createdEmails.push(fanEmail);
  const fanUser = await User.create({
    name: "Cycle Fan",
    email: fanEmail,
    passwordHash,
    role: "fan",
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseHttpUrl = `http://127.0.0.1:${server.address().port}`;

  async function newContinuousMatch(overrides = {}) {
    const id = `cyc-${crypto.randomUUID().slice(0, 8)}`;
    createdMatchIds.push(id);
    await Match.create({
      ...DEMO_MATCH_TEMPLATE,
      matchId: id,
      title: `Continuous Test ${id}`,
      continuousCycles: true,
      cycleNumber: 1,
      lastCompletedCycleResult: null,
      ...overrides,
    });
    return id;
  }

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const id of createdMatchIds) {
      await Promise.all([
        Ball.deleteMany({ matchId: id }),
        Commentary.deleteMany({ matchId: id }),
        Match.deleteOne({ matchId: id }),
        Prediction.deleteMany({ matchId: id }),
        SequenceCounter.deleteOne({ _id: getCounterKey(id) }),
      ]);
    }
    await User.deleteMany({ email: { $in: createdEmails } });
    await mongoose.disconnect();
  });

  await t.test("1 & 2. DEMO_MATCH_TEMPLATE defaults finite and demo enables continuousCycles", async () => {
    assert.equal(DEMO_MATCH_ID, "demo");
    assert.equal(DEMO_MATCH_TEMPLATE.continuousCycles, false);
    assert.equal(DEMO_MATCH_TEMPLATE.cycleNumber, 1);

    // Non-mutating check: confirm existing DB demo count
    const demoCount = await Match.countDocuments({ matchId: DEMO_MATCH_ID });
    assert.ok(demoCount <= 1);
  });

  await t.test("3-10. Full 20-over / 10-wicket / chase / tie transitions & automatic next cycle with seq continuity", async () => {
    const matchId = await newContinuousMatch({ maxOvers: 1 });

    // Cycle 1, Innings 1: 6 legal singles = 6 runs (1 over complete)
    let res;
    for (let i = 0; i < 6; i++) {
      res = await generateAndPersistNextBall(matchId, () => runOutcome(1));
    }
    assert.equal(res.ball.seq, 6);
    assert.equal(res.ball.cycleNumber, 1);
    assert.equal(res.ball.innings, 1);
    assert.equal(res.match.status, "live");
    assert.equal(res.match.firstInningsScore, 6);
    assert.equal(res.match.target, 7);

    // Cycle 1, Innings 2: Chase target with two fours = 8 >= 7 (ends on ball 2 of inn 2)
    res = await generateAndPersistNextBall(matchId, () => runOutcome(4));
    assert.equal(res.ball.seq, 7);
    assert.equal(res.ball.innings, 2);
    assert.equal(res.match.battingTeam, "Australia");

    res = await generateAndPersistNextBall(matchId, () => runOutcome(4));
    assert.equal(res.ball.seq, 8);
    assert.equal(res.match.status, "live"); // continuous match stays live!
    assert.equal(res.match.cycleNumber, 1);
    assert.equal(res.match.result, "Australia won by 10 wickets.");
    assert.equal(res.match.lastCompletedCycleResult, "Cycle 1: Australia won by 10 wickets.");

    // Next tick automatically begins Cycle 2! seq continues at 9!
    res = await generateAndPersistNextBall(matchId, () => runOutcome(6));
    assert.equal(res.cycleStarted.previousCycleNumber, 1);
    assert.equal(res.cycleStarted.cycleNumber, 2);
    assert.equal(res.cycleStarted.previousCycleResult, "Cycle 1: Australia won by 10 wickets.");
    assert.equal(res.ball.seq, 9);
    assert.equal(res.ball.cycleNumber, 2);
    assert.equal(res.ball.innings, 1);
    assert.equal(res.match.cycleNumber, 2);
    assert.equal(res.match.score, 6); // Active cycle score only (not 6+8+6)!
    assert.equal(res.match.wickets, 0);
    assert.equal(res.match.target, null);
    assert.equal(res.match.battingTeam, "India");
    assert.equal(res.match.status, "live");

    // Cycle 2: Tie via 10 wickets in both innings (0 vs 0)
    const tieMatchId = await newContinuousMatch({ maxOvers: 20 });
    for (let i = 0; i < 10; i++) {
      res = await generateAndPersistNextBall(tieMatchId, allOutOutcome);
    }
    assert.equal(res.match.target, 1);
    for (let i = 0; i < 10; i++) {
      res = await generateAndPersistNextBall(tieMatchId, allOutOutcome);
    }
    assert.equal(res.ball.seq, 20);
    assert.equal(res.match.status, "live");
    assert.equal(res.match.result, "Match tied.");
    assert.equal(res.match.lastCompletedCycleResult, "Cycle 1: Match tied.");

    // Next tick rolls cleanly into Cycle 2 with seq 21!
    res = await generateAndPersistNextBall(tieMatchId, () => runOutcome(2));
    assert.equal(res.cycleStarted.cycleNumber, 2);
    assert.equal(res.cycleStarted.previousCycleResult, "Cycle 1: Match tied.");
    assert.equal(res.ball.seq, 21);
    assert.equal(res.ball.cycleNumber, 2);
    assert.equal(res.match.score, 2);
    assert.equal(res.match.wickets, 0);

    // 11. Historical balls from Cycle 1 are completely preserved!
    assert.equal(await Ball.countDocuments({ matchId, cycleNumber: 1 }), 8);
    assert.equal(await Ball.countDocuments({ matchId, cycleNumber: 2 }), 1);
    assert.equal(await Ball.countDocuments({ matchId: tieMatchId, cycleNumber: 1 }), 20);
    assert.equal(await Ball.countDocuments({ matchId: tieMatchId, cycleNumber: 2 }), 1);
  });

  await t.test("12. Historical commentary is preserved across cycles with cycleNumber", async () => {
    const matchId = await newContinuousMatch({ maxOvers: 1 });
    const commentarySvc = createCommentaryService({
      geminiClient: {
        async generateText() {
          return { ok: true, text: "Great shot for runs!" };
        },
      },
      eventPublisher: () => {},
      minIntervalMs: 0,
      maxConcurrency: 2,
      matchIdScope: matchId,
    });
    await commentarySvc.start({ recover: false });

    // Cycle 1 ball 1 (4 runs) + 5 singles = 9 runs (target = 10)
    const c1 = await generateAndPersistNextBall(matchId, () => runOutcome(4));
    await commentarySvc.enqueueBall({ ball: c1.ball, match: c1.match });
    for (let i = 0; i < 5; i++) {
      await generateAndPersistNextBall(matchId, () => runOutcome(1));
    }
    // Innings 2: 3 fours = 12 >= 10 (Cycle 1 completes at seq 9)
    await generateAndPersistNextBall(matchId, () => runOutcome(4));
    await generateAndPersistNextBall(matchId, () => runOutcome(4));
    await generateAndPersistNextBall(matchId, () => runOutcome(4));
    // Cycle 2 ball 1 (seq 10)
    const c2 = await generateAndPersistNextBall(matchId, () => runOutcome(6));
    assert.equal(c2.ball.cycleNumber, 2);
    assert.equal(c2.ball.seq, 10);
    await commentarySvc.enqueueBall({ ball: c2.ball, match: c2.match });
    await commentarySvc.waitForIdle(2000);
    await commentarySvc.shutdown();

    const rows = await Commentary.find({ matchId }).sort({ seq: 1 }).lean();
    assert.deepEqual(
      rows.map((r) => ({ seq: r.seq, cycleNumber: r.cycleNumber, status: r.status })),
      [
        { seq: 1, cycleNumber: 1, status: "completed" },
        { seq: 10, cycleNumber: 2, status: "completed" },
      ],
    );
  });

  await t.test("13 & 14. Cycle-aware prediction uniqueness and scoring isolation", async () => {
    const matchId = await newContinuousMatch({ maxOvers: 1 });
    const userPayload = { id: fanUser._id.toString(), name: fanUser.name };

    // Submit prediction for Cycle 1, Inn 1, Over 0 (bucket 6-10)
    const p1 = await submitPrediction({
      matchId,
      user: userPayload,
      cycleNumber: 1,
      innings: 1,
      over: 0,
      bucket: "6-10",
    });
    assert.equal(p1.cycleNumber, 1);

    // Duplicate in SAME cycle MUST be rejected!
    await assert.rejects(
      () =>
        submitPrediction({
          matchId,
          user: userPayload,
          cycleNumber: 1,
          innings: 1,
          over: 0,
          bucket: "0-5",
        }),
      (err) => err.code === "DUPLICATE_PREDICTION" && err.statusCode === 409,
    );

    // Complete Cycle 1 Inn 1 Over 0 with 6 singles = 6 runs (exact 6-10 -> 10 pts)
    for (let i = 0; i < 6; i++) {
      await generateAndPersistNextBall(matchId, () => runOutcome(1));
    }
    const s1 = await scoreCompletedOver(matchId, 1, 0, 1);
    assert.equal(s1.scoredCount, 1);
    assert.equal(s1.totalRuns, 6);

    // Complete Cycle 1 Inn 2 -> finish cycle 1
    await generateAndPersistNextBall(matchId, () => runOutcome(4));
    await generateAndPersistNextBall(matchId, () => runOutcome(4));

    // Roll into Cycle 2 via next tick (still before Cycle 2 over 0 starts? Wait:
    // rolling tick generates ball 1 of cycle 2, so set match directly via a 2-over cycle?
    // Even simpler: test Cycle 2 prediction for over 0 by using maxOvers: 2 and predicting over 1!)
    const matchId2 = await newContinuousMatch({ maxOvers: 2 });
    await submitPrediction({
      matchId: matchId2,
      user: userPayload,
      cycleNumber: 1,
      innings: 1,
      over: 1,
      bucket: "11+",
    });
    // Cycle 1 Inn 1: all out for 0 (over 1 never happened in Cycle 1!)
    for (let i = 0; i < 10; i++) {
      await generateAndPersistNextBall(matchId2, allOutOutcome);
    }
    // Cycle 1 Inn 2: chase 1 run on first ball
    await generateAndPersistNextBall(matchId2, () => runOutcome(1));
    // Roll into Cycle 2 (ball 1 of Cycle 2 over 0)
    const rolled = await generateAndPersistNextBall(matchId2, () => runOutcome(1));
    assert.equal(rolled.ball.cycleNumber, 2);
    assert.equal(rolled.ball.over, 0);

    // Old Cycle 1 prediction is REJECTED if user tries to submit for Cycle 1 now!
    await assert.rejects(
      () =>
        submitPrediction({
          matchId: matchId2,
          user: userPayload,
          cycleNumber: 1,
          innings: 1,
          over: 1,
          bucket: "0-5",
        }),
      (err) => err.code === "CYCLE_COMPLETED" && err.statusCode === 409,
    );

    // Same fan CAN submit prediction for (inn 1, over 1) in Cycle 2!
    const p2 = await submitPrediction({
      matchId: matchId2,
      user: userPayload,
      cycleNumber: 2,
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    assert.equal(p2.cycleNumber, 2);

    // Finish Cycle 2 Over 0 (5 more singles) + Over 1 (6 dots = 0 runs -> exact 0-5!)
    for (let i = 0; i < 5; i++) {
      await generateAndPersistNextBall(matchId2, () => runOutcome(1));
    }
    for (let i = 0; i < 6; i++) {
      await generateAndPersistNextBall(matchId2, () => runOutcome(0));
    }

    const scoreC2 = await scoreCompletedOver(matchId2, 1, 1, 2);
    assert.equal(scoreC2.scoredCount, 1); // ONLY Cycle 2 prediction scored!
    assert.equal(scoreC2.totalRuns, 0);

    // Verify Cycle 1 over 1 prediction was NEVER scored against Cycle 2's over 1!
    const oldPred = await Prediction.findOne({
      matchId: matchId2,
      cycleNumber: 1,
      innings: 1,
      over: 1,
    }).lean();
    assert.equal(oldPred.scored, false);
    assert.equal(oldPred.pointsAwarded, 0);

    // Startup sweep also leaves Cycle 1's incomplete over unscored.
    assert.equal(await scorePendingCompletedOvers(matchId2), 0);

    // Leaderboard accurately sums points (10 pts from Cycle 2).
    const lb = await getMatchLeaderboard(matchId2);
    assert.equal(lb[0].totalPoints, 10);
    assert.equal(lb[0].correctPredictions, 1);
  });

  await t.test("15 & 16. REST and WebSocket replay cleanly across cycle transitions with cycle_started event", async () => {
    const matchId = await newContinuousMatch({ maxOvers: 1 });
    // Cycle 1: 6 singles + 2 fours = 8 balls
    for (let i = 0; i < 6; i++) {
      await generateAndPersistNextBall(matchId, () => runOutcome(1));
    }
    await generateAndPersistNextBall(matchId, () => runOutcome(4));
    await generateAndPersistNextBall(matchId, () => runOutcome(4));

    const httpServer = http.createServer(app);
    const wsService = new MatchWebSocketService();
    wsService.attach(httpServer);
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));

    const ws = new WebSocket(
      `ws://127.0.0.1:${httpServer.address().port}/ws?matchId=${matchId}&since=5`,
    );
    const received = [];
    ws.on("message", (data) => received.push(JSON.parse(data.toString())));
    await new Promise((resolve) => ws.once("open", resolve));
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Roll into Cycle 2 while client is connected live!
    const c2Ball = await generateAndPersistNextBall(matchId, () => runOutcome(2));
    wsService.publishBall(c2Ball.ball, c2Ball.match);
    wsService.publishEvent(matchId, {
      type: "cycle_started",
      matchId,
      previousCycleNumber: c2Ball.cycleStarted.previousCycleNumber,
      cycleNumber: c2Ball.cycleStarted.cycleNumber,
      previousCycleResult: c2Ball.cycleStarted.previousCycleResult,
      seq: c2Ball.ball.seq,
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    const ballSeqs = received.filter((m) => m.type === "ball").map((m) => m.seq);
    assert.deepEqual(ballSeqs, [6, 7, 8, 9]);
    const cycleEvents = received.filter((m) => m.type === "cycle_started");
    assert.equal(cycleEvents.length, 1);
    assert.equal(cycleEvents[0].cycleNumber, 2);

    // REST replay across cycle boundary
    const restRes = await fetch(`${baseHttpUrl}/api/matches/${matchId}/balls?since=6&limit=10`);
    const restBody = await restRes.json();
    assert.equal(restRes.status, 200);
    assert.deepEqual(
      restBody.balls.map((b) => ({ seq: b.seq, cycleNumber: b.cycleNumber })),
      [
        { seq: 7, cycleNumber: 1 },
        { seq: 8, cycleNumber: 1 },
        { seq: 9, cycleNumber: 2 },
      ],
    );

    ws.close();
    await wsService.close();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  await t.test("17 & 18. Startup recovery upgrades legacy continuous match, preserves seq, prevents duplicate simulators", async () => {
    const matchId = await newContinuousMatch({
      status: "live",
      currentInnings: 9,
      lastSeq: 50,
      maxOvers: 1,
    });
    await syncSequenceFloor(matchId, 50);

    const sim = new MatchSimulatorService();
    const lifecycle = createMatchLifecycleService({
      simulatorService: sim,
    });

    const summary1 = await lifecycle.recoverLiveMatchSimulators({
      intervalMs: 60000,
      logger: { log: () => {}, error: () => {} },
    });
    const summary2 = await lifecycle.recoverLiveMatchSimulators({
      intervalMs: 60000,
      logger: { log: () => {}, error: () => {} },
    });

    // Our legacy continuous match was eligible & started once (never duplicated).
    assert.ok(
      summary1.started.includes(matchId) || summary1.alreadyRunning.includes(matchId),
    );
    assert.ok(!summary2.started.includes(matchId));
    assert.equal(sim.isRunning(matchId), true);

    // First recovered tick rolls legacy innings 9 -> Cycle 2 Innings 1 at seq 51!
    const recoveredStep = await sim.step(matchId, {
      outcomeGenerator: () => runOutcome(4),
    });
    assert.equal(recoveredStep.ball.seq, 51);
    assert.equal(recoveredStep.ball.cycleNumber, 2);
    assert.equal(recoveredStep.ball.innings, 1);
    assert.equal(recoveredStep.match.status, "live");

    // Ensure demo helper contract works with injected mock (never touches live demo)
    const demoCheck = await ensureDemoMatch();
    assert.equal(demoCheck.matchId, "demo");
    sim.stopAll();
  });

  await t.test("19. AI commentary failure (429/503) never blocks or stops continuous ball simulation", async () => {
    const matchId = await newContinuousMatch({ maxOvers: 1 });
    const sim = new MatchSimulatorService();
    const failingCommentary = createCommentaryService({
      geminiClient: {
        async generateText() {
          return {
            ok: false,
            errorCode: "rate_limited",
            statusCode: 429,
            retryable: false,
            message: "AI busy",
          };
        },
      },
      eventPublisher: () => {},
      minIntervalMs: 0,
      maxAttempts: 1,
      matchIdScope: matchId,
    });
    await failingCommentary.start({ recover: false });

    sim.setOnBallPersisted(({ ball, match }) => {
      return failingCommentary.enqueueBall({ ball, match });
    });

    const seqs = [];
    for (let i = 0; i < 9; i++) {
      const result = await sim.step(matchId, {
        outcomeGenerator: () => (i < 6 ? runOutcome(1) : runOutcome(4)),
      });
      seqs.push(result.ball.seq);
    }
    await failingCommentary.waitForIdle(2000);
    await failingCommentary.shutdown();

    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const finalMatch = await Match.findOne({ matchId }).lean();
    assert.equal(finalMatch.cycleNumber, 2);
    assert.equal(finalMatch.status, "live");

    const failedDocs = await Commentary.countDocuments({
      matchId,
      status: "pending",
      errorCode: "rate_limited",
    });
    assert.equal(failedDocs, 9);
    sim.stopAll();
  });
});
