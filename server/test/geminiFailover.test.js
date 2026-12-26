require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const Ball = require("../src/models/Ball");
const Commentary = require("../src/models/Commentary");
const Match = require("../src/models/Match");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const { createCommentaryFailoverClient } = require("../src/services/commentaryGeminiClient");
const {
  createCommentaryService,
  getCommentaryStatsByMatch,
} = require("../src/services/commentaryService");
const { GeminiQuotaCoordinator } = require("../src/services/geminiQuotaCoordinator");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const { MatchSimulatorService } = require("../src/services/simulatorService");

const ok = (text = "Generated once") => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { totalTokenCount: 7 } }) });
const limited = () => ({ ok: false, status: 429, headers: new Map([["retry-after", "20"]]), json: async () => ({ error: { message: "quota" } }) });

test("commentary fails over only to a configured independent quota group", async () => {
  const calls = [];
  const client = createCommentaryFailoverClient({
    coordinator: new GeminiQuotaCoordinator(),
    getApiKey: () => "primary-secret",
    getFallbackApiKey: () => "fallback-secret",
    quotaGroup: "project-primary",
    fallbackQuotaGroup: "project-fallback",
    maxRetries: 0,
    logger: { error() {} },
    fetchImpl: async (_url, init) => {
      calls.push(init.headers["x-goog-api-key"]);
      return calls.length === 1 ? limited() : ok();
    },
  });
  const result = await client.generateText({ prompt: "same logical request", dedupeKey: "ball-1" });
  assert.equal(result.ok, true);
  assert.equal(result.credentialLabel, "Commentary Fallback");
  assert.deepEqual(calls, ["primary-secret", "fallback-secret"]);
  assert.equal(JSON.stringify(result).includes("secret"), false);

  // checkHealth() must report available when independent fallback is healthy!
  const healthAfterPrimary429 = await client.checkHealth();
  assert.equal(healthAfterPrimary429.available, true);
  assert.equal(healthAfterPrimary429.activeCredential, "Commentary Fallback");
  assert.equal(healthAfterPrimary429.primaryAvailable, false);
  assert.equal(healthAfterPrimary429.fallbackAvailable, true);
});

test("commentary does not switch keys when primary and fallback share a quota group", async () => {
  const calls = [];
  const client = createCommentaryFailoverClient({
    coordinator: new GeminiQuotaCoordinator(),
    getApiKey: () => "primary-secret",
    getFallbackApiKey: () => "fallback-secret",
    quotaGroup: "same-project",
    fallbackQuotaGroup: "same-project",
    maxRetries: 0,
    logger: { error() {} },
    fetchImpl: async (_url, init) => { calls.push(init.headers["x-goog-api-key"]); return limited(); },
  });
  const result = await client.generateText({ prompt: "same logical request" });
  assert.equal(result.statusCode, 429);
  assert.deepEqual(calls, ["primary-secret"]);

  const health = await client.checkHealth();
  assert.equal(health.available, false);
  assert.equal(health.fallbackAvailable, false);
});

test("fallback persistence, WS credentialLabel, stats separation, stuck-processing recovery, and non-blocking simulator", async (t) => {
  await connectDB();
  await Promise.all([Ball.init(), Commentary.init(), Match.init(), SequenceCounter.init()]);

  const matchId = `failover-${crypto.randomUUID().slice(0, 8)}`;
  await Match.create({ ...DEMO_MATCH_TEMPLATE, matchId, title: "Failover Audit Match" });

  t.after(async () => {
    await Promise.all([
      Ball.deleteMany({ matchId }),
      Commentary.deleteMany({ matchId }),
      Match.deleteOne({ matchId }),
      SequenceCounter.deleteOne({ _id: getCounterKey(matchId) }),
    ]);
    await mongoose.disconnect();
  });

  const events = [];
  let mode = "fallback_ok";
  let gateResolve;
  const slowGate = new Promise((r) => { gateResolve = r; });

  const service = createCommentaryService({
    aiClient: {
      async generateText({ prompt }) {
        if (mode === "throw_unexpected") {
          throw new Error("Simulated unexpected crash");
        }
        if (mode === "slow") {
          await slowGate;
          return { ok: true, text: "Primary commentary OK", credentialLabel: "Commentary Primary" };
        }
        if (prompt.includes('"overBall":"0.2"')) {
          return { ok: false, statusCode: 429, errorCode: "rate_limited", retryable: false, message: "limited" };
        }
        return {
          ok: true,
          text: "Fallback AI nailed the boundary call!",
          credentialLabel: "Commentary Fallback",
        };
      },
    },
    eventPublisher: (_id, payload) => events.push(payload),
    enableRuleBasedFallback: true,
    maxAttempts: 1,
    minIntervalMs: 0,
    matchIdScope: matchId,
    logger: { error() {} },
  });
  await service.start({ recover: false });

  const sim = new MatchSimulatorService();
  sim.setOnBallPersisted(({ ball, match }) => service.enqueueBall({ ball, match }));

  // Ball 1: Fallback AI succeeds -> saved at seq 1 with credentialLabel + emitted via WS
  const b1 = await sim.step(matchId, { outcomeGenerator: () => ({ runs: 4, extras: 0, extraType: "none", wicket: false }) });
  // Ball 2: AI fails -> [Rule-based] fallbackText saved (text stays "", never counted as AI)
  const b2 = await sim.step(matchId, { outcomeGenerator: () => ({ runs: 1, extras: 0, extraType: "none", wicket: false }) });
  await service.waitForIdle(2000);

  assert.equal(b1.ball.seq, 1);
  assert.equal(b2.ball.seq, 2);

  const c1 = await Commentary.findOne({ matchId, seq: 1 }).lean();
  assert.equal(c1.status, "completed");
  assert.equal(c1.credentialLabel, "Commentary Fallback");
  assert.equal(c1.text, "Fallback AI nailed the boundary call!");

  const ev1 = events.find((e) => e.seq === 1);
  assert.equal(ev1.credentialLabel, "Commentary Fallback");

  // Ball 3: Unexpected worker exception must NOT leave ball stuck in "processing"
  mode = "throw_unexpected";
  const b3 = await sim.step(matchId, { outcomeGenerator: () => ({ runs: 0, extras: 0, extraType: "none", wicket: false }) });
  await service.waitForIdle(2000);
  const c3 = await Commentary.findOne({ matchId, seq: b3.ball.seq }).lean();
  assert.equal(c3.status, "failed");
  assert.equal(c3.isFallback, true);
  assert.match(c3.fallbackText, /^\[Rule-based\]/);

  // Ball 4: Simulator does NOT block even if AI hangs
  mode = "slow";
  const t0 = Date.now();
  const b4 = await sim.step(matchId, { outcomeGenerator: () => ({ runs: 6, extras: 0, extraType: "none", wicket: false }) });
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(b4.ball.seq, 4);
  gateResolve();
  await service.waitForIdle(2000);
  await service.shutdown();

  // Stats accurately separate Primary (1), Fallback (1), and Rule-based (2)
  const stats = await getCommentaryStatsByMatch(matchId);
  assert.deepEqual(stats, {
    completedCount: 2,
    primaryCount: 1,
    fallbackCount: 1,
    ruleBasedCount: 2,
  });
});
