require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { test } = require("node:test");
const Ball = require("../src/models/Ball");
const Commentary = require("../src/models/Commentary");
const CommentaryBackfillState = require("../src/models/CommentaryBackfillState");
const Match = require("../src/models/Match");
const connectDB = require("../src/config/db");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const {
  createCommentaryService,
  getCommentaryStatsByMatch,
} = require("../src/services/commentaryService");

const quietLogger = { error() {} };

async function createMatch(matchId) {
  await Match.create({
    ...DEMO_MATCH_TEMPLATE,
    matchId,
    title: `Commentary queue ${matchId}`,
  });
}

async function createBall(matchId, seq, overrides = {}) {
  return Ball.create({
    matchId,
    seq,
    cycleNumber: 1,
    innings: 1,
    over: Math.floor((seq - 1) / 6),
    ball: ((seq - 1) % 6) + 1,
    batter: "Test batter",
    bowler: "Test bowler",
    runs: 1,
    extras: 0,
    extraType: "none",
    wicket: false,
    wicketType: null,
    legalDelivery: true,
    totalRuns: 1,
    timestamp: new Date(),
    ...overrides,
  });
}

test("commentary jobs are durable, uniquely claimed, recoverable, and backfillable", async (t) => {
  await connectDB();
  await Promise.all([
    Ball.init(),
    Commentary.init(),
    CommentaryBackfillState.init(),
    Match.init(),
  ]);
  const matchIds = [];
  const services = [];
  const addMatch = async () => {
    const matchId = `commentary-queue-${crypto.randomUUID().slice(0, 10)}`;
    matchIds.push(matchId);
    await createMatch(matchId);
    return matchId;
  };
  const addService = (options) => {
    const service = createCommentaryService({
      minIntervalMs: 0,
      jitterMs: 0,
      processingLeaseMs: 300,
      retryDelaysMs: [20, 20],
      logger: quietLogger,
      aiClient: {
        async generateText() {
          return {
            ok: true,
            provider: "gemini",
            text: "A verified delivery from the test provider.",
          };
        },
      },
      ...options,
    });
    services.push(service);
    return service;
  };

  t.after(async () => {
    for (const service of services) await service.shutdown();
    await Promise.all([
      Ball.deleteMany({ matchId: { $in: matchIds } }),
      Commentary.deleteMany({ matchId: { $in: matchIds } }),
      CommentaryBackfillState.deleteMany({ matchId: { $in: matchIds } }),
      Match.deleteMany({ matchId: { $in: matchIds } }),
    ]);
    await mongoose.disconnect();
  });

  await t.test("concurrent enqueue persists one job and the database unique index rejects duplicates", async () => {
    const matchId = await addMatch();
    const ball = await createBall(matchId, 1);
    let generationCalls = 0;
    const service = addService({
      matchIdScope: matchId,
      aiClient: {
        async generateText() {
          generationCalls += 1;
          return {
            ok: true,
            provider: "gemini",
            text: "A verified delivery from the test provider.",
          };
        },
      },
    });
    const results = await Promise.all([
      service.enqueueBall({ ball }),
      service.enqueueBall({ ball }),
      service.enqueueBall({ ball }),
    ]);
    assert.equal(results.filter((result) => result.created).length, 1);
    assert.equal(await Commentary.countDocuments({ matchId }), 1);
    const commentaryIndexes = await Commentary.collection.indexes();
    assert.ok(
      commentaryIndexes.some(
        (index) =>
          index.unique === true &&
          index.key.matchId === 1 &&
          index.key.cycleNumber === 1 &&
          index.key.innings === 1 &&
          index.key.seq === 1,
      ),
    );

    await assert.rejects(
      Commentary.create({
        matchId,
        ballId: ball._id,
        seq: ball.seq,
        cycleNumber: ball.cycleNumber,
        innings: ball.innings,
        over: ball.over,
        ball: ball.ball,
        status: "pending",
      }),
      (error) => error?.code === 11000,
    );

    await service.start({ recover: false });
    await service.waitForIdle(5000);
    const saved = await Commentary.findOne({ matchId }).lean();
    assert.equal(generationCalls, 1);
    assert.equal(saved.matchId, matchId);
    assert.equal(saved.cycleNumber, ball.cycleNumber);
    assert.equal(saved.innings, ball.innings);
    assert.equal(saved.seq, ball.seq);
    assert.equal(saved.status, "completed");
    assert.equal(saved.source, "primary_ai");
    assert.equal(await Commentary.countDocuments({ matchId }), 1);
  });

  await t.test("atomic claims prevent two workers and restart recovers an expired lease", async () => {
    const matchId = await addMatch();
    const ball = await createBall(matchId, 1);
    let calls = 0;
    let releaseProvider;
    const providerGate = new Promise((resolve) => {
      releaseProvider = resolve;
    });
    const first = addService({
      matchIdScope: matchId,
      aiClient: {
        async generateText() {
          calls += 1;
          await providerGate;
          return { ok: true, provider: "gemini", text: "One verified delivery." };
        },
      },
    });
    await first.enqueueBall({ ball });
    await first.start({ recover: false });
    const second = addService({
      matchIdScope: matchId,
      aiClient: {
        async generateText() {
          calls += 1;
          return { ok: true, provider: "gemini", text: "Duplicate worker output." };
        },
      },
    });
    await second.start({ recover: false });
    const claimDeadline = Date.now() + 1500;
    while (calls === 0 && Date.now() < claimDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls, 1);
    releaseProvider();
    await Promise.all([first.waitForIdle(2000), second.waitForIdle(2000)]);
    await first.shutdown();
    await second.shutdown();

    const recoveredMatchId = await addMatch();
    const recoveredBall = await createBall(recoveredMatchId, 1);
    const pendingBall = await createBall(recoveredMatchId, 2);
    const persistenceOnly = addService({ matchIdScope: recoveredMatchId });
    await persistenceOnly.enqueueBall({ ball: recoveredBall });
    await persistenceOnly.enqueueBall({ ball: pendingBall });
    await Commentary.updateOne(
      { matchId: recoveredMatchId, seq: 1 },
      {
        $set: {
          status: "processing",
          attempts: 1,
          processingStartedAt: new Date(Date.now() - 5000),
          processingLeaseUntil: new Date(Date.now() - 1000),
          processingToken: "crashed-worker",
        },
      },
    );
    await persistenceOnly.shutdown();

    let recoveryCalls = 0;
    const restarted = addService({
      matchIdScope: recoveredMatchId,
      aiClient: {
        async generateText() {
          recoveryCalls += 1;
          return { ok: true, provider: "gemini", text: "Recovered after restart." };
        },
      },
    });
    await restarted.start();
    await restarted.waitForIdle(2000);
    await restarted.shutdown();
    assert.equal(recoveryCalls, 2);
    const recovered = await Commentary.find({ matchId: recoveredMatchId }).sort({ seq: 1 }).lean();
    assert.deepEqual(
      recovered.map((row) => ({
        seq: row.seq,
        status: row.status,
        source: row.source,
      })),
      [
        { seq: 1, status: "completed", source: "primary_ai" },
        { seq: 2, status: "completed", source: "primary_ai" },
      ],
    );

    const afterRestart = addService({
      matchIdScope: recoveredMatchId,
      aiClient: { generateText: async () => assert.fail("completed job was reclaimed") },
    });
    await afterRestart.start();
    await afterRestart.waitForIdle(500);
    await afterRestart.shutdown();
    assert.equal(
      await Commentary.countDocuments({ matchId: recoveredMatchId, status: "completed" }),
      2,
    );
  });

  await t.test("provider cooldown defers jobs; retry cap and rule fallback stay distinct from AI", async () => {
    const cooldownMatchId = await addMatch();
    const cooldownBall = await createBall(cooldownMatchId, 1);
    let providerInvocations = 0;
    const cooldownService = addService({
      matchIdScope: cooldownMatchId,
      maxAttempts: 2,
      aiClient: {
        getPublicMetrics: () => ({
          providers: [{ provider: "gemini", cooldownRemainingMs: 5000 }],
        }),
        async generateText() {
          providerInvocations += 1;
          return {
            ok: false,
            errorCode: "all_providers_unavailable",
            retryable: true,
            retryAfterMs: 5000,
            attempts: [{ provider: "gemini", skipped: true }],
          };
        },
      },
    });
    await cooldownService.enqueueBall({ ball: cooldownBall });
    await cooldownService.start({ recover: false });
    await cooldownService.waitForIdle(1000);
    const deferred = await Commentary.findOne({ matchId: cooldownMatchId }).lean();
    assert.equal(providerInvocations, 1);
    assert.equal(deferred.status, "pending");
    assert.equal(deferred.retryCount, 0);
    assert.ok(new Date(deferred.nextRetryAt).getTime() > Date.now());
    await cooldownService.shutdown();

    const retryMatchId = await addMatch();
    const retryBall = await createBall(retryMatchId, 1);
    const failed = addService({
      matchIdScope: retryMatchId,
      maxAttempts: 2,
      aiClient: {
        async generateText() {
          return {
            ok: false,
            errorCode: "network_error",
            retryable: true,
          };
        },
      },
    });
    await failed.enqueueBall({ ball: retryBall });
    await failed.start({ recover: false });
    await failed.waitForIdle(2000);
    const failedDoc = await Commentary.findOne({ matchId: retryMatchId }).lean();
    assert.equal(failedDoc.status, "failed");
    assert.equal(failedDoc.retryCount, 1);
    assert.equal(failedDoc.attempts, 2);
    assert.equal(failedDoc.source, "rule_based");
    assert.equal(failedDoc.isFallback, true);
    const fallbackStats = await getCommentaryStatsByMatch(retryMatchId);
    assert.deepEqual(fallbackStats, {
      completedCount: 0,
      primaryCount: 0,
      fallbackCount: 0,
      ruleBasedCount: 1,
    });

    await failed.shutdown();
    assert.deepEqual(await failed.retryFailedJobs({ matchId: retryMatchId }), {
      requeued: 1,
    });

    const recoveredRetry = addService({
      matchIdScope: retryMatchId,
      aiClient: {
        async generateText() {
          return {
            ok: true,
            provider: "groq",
            text: "A verified delivery after retry.",
          };
        },
      },
    });
    await recoveredRetry.start();
    await recoveredRetry.waitForIdle(1000);
    const recoveredDoc = await Commentary.findOne({ matchId: retryMatchId }).lean();
    assert.equal(recoveredDoc.status, "completed");
    assert.equal(recoveredDoc.source, "fallback_provider_ai");
    assert.equal(recoveredDoc.isFallback, false);
    assert.equal(recoveredDoc.fallbackText, "");
    assert.deepEqual(await getCommentaryStatsByMatch(retryMatchId), {
      completedCount: 1,
      primaryCount: 0,
      fallbackCount: 1,
      ruleBasedCount: 0,
    });
    await recoveredRetry.shutdown();
  });

  await t.test("historical backfill skips existing AI records and pauses/resumes within its batch limit", async () => {
    const matchId = await addMatch();
    const balls = [];
    for (let seq = 1; seq <= 3; seq += 1) {
      balls.push(await createBall(matchId, seq));
    }
    await Commentary.create({
      matchId,
      ballId: balls[0]._id,
      seq: balls[0].seq,
      cycleNumber: balls[0].cycleNumber,
      innings: balls[0].innings,
      over: balls[0].over,
      ball: balls[0].ball,
      status: "completed",
      source: "primary_ai",
      text: "Existing verified AI commentary.",
      isFallback: false,
      credentialLabel: "Commentary Primary",
    });
    const service = addService({ matchIdScope: matchId });
    await service.startBackfill({ matchId, maxBalls: 2, batchSize: 1 });
    assert.deepEqual(await service.runBackfillBatch(), {
      processed: 1,
      jobsCreated: 0,
      completed: false,
      paused: false,
    });
    await service.pauseBackfill(matchId);
    assert.equal((await service.runBackfillBatch()).processed, 0);
    const paused = await CommentaryBackfillState.findOne({ matchId }).lean();
    assert.equal(paused.status, "paused");
    assert.equal(paused.scannedBalls, 1);

    await service.resumeBackfill({ matchId, maxBalls: 1 });
    const capped = await service.runBackfillBatch();
    assert.equal(capped.paused, true);
    const capState = await CommentaryBackfillState.findOne({ matchId }).lean();
    assert.equal(capState.status, "paused");
    await service.resumeBackfill({ matchId, maxBalls: 1 });
    await service.runBackfillBatch();
    const rows = await Commentary.find({ matchId }).sort({ seq: 1 }).lean();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].text, "Existing verified AI commentary.");
    assert.deepEqual(
      rows.slice(1).map((row) => ({
        seq: row.seq,
        status: row.status,
        isBackfill: row.isBackfill,
      })),
      [
        { seq: 2, status: "pending", isBackfill: true },
        { seq: 3, status: "pending", isBackfill: true },
      ],
    );
    const progress = await service.getStats();
    assert.equal(progress.backfillProgress.status, "completed");
    assert.equal(progress.backfillProgress.jobsCreated, 2);
    assert.equal(progress.missingCommentaryCount, 0);
  });

  await t.test("live jobs are claimed before historical work", async () => {
    const matchId = await addMatch();
    const historicalBall = await createBall(matchId, 1);
    const liveBall = await createBall(matchId, 2);
    const observed = [];
    const service = addService({
      matchIdScope: matchId,
      aiClient: {
        async generateText({ prompt }) {
          const seq = Number(prompt.match(/"seq":(\d+)/)?.[1]);
          observed.push(seq);
          return { ok: true, text: `Verified sequence ${seq}.` };
        },
      },
    });
    await service.enqueueBall({ ball: historicalBall });
    await service.enqueueBall({ ball: liveBall });
    await Commentary.updateOne(
      { matchId, seq: historicalBall.seq },
      { $set: { isBackfill: true, priority: 10 } },
    );
    await Commentary.updateOne(
      { matchId, seq: liveBall.seq },
      { $set: { isBackfill: false, priority: 1010 } },
    );
    await service.start({ recover: false });
    await service.waitForIdle(5000);
    const priorityRows = await Commentary.find({ matchId }).sort({ seq: 1 }).lean();
    await service.shutdown();
    assert.deepEqual(
      observed,
      [2, 1],
      `Observed ${JSON.stringify(observed)}; states ${JSON.stringify(priorityRows.map(({ seq, status, retryCount, nextRetryAt }) => ({ seq, status, retryCount, nextRetryAt })))}`,
    );
  });
});
