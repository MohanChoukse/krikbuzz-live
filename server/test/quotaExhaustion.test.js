require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const Ball = require("../src/models/Ball");
const ChatMessage = require("../src/models/ChatMessage");
const Commentary = require("../src/models/Commentary");
const Match = require("../src/models/Match");
const MatchSummary = require("../src/models/MatchSummary");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const { getModuleDiagnostics } = require("../src/services/aiProvider");
const { createAskMatchService } = require("../src/services/askMatchService");
const { createCommentaryFailoverClient } = require("../src/services/commentaryGeminiClient");
const {
  createCommentaryService,
  getCommentaryStatsByMatch,
} = require("../src/services/commentaryService");
const { createGeminiClient } = require("../src/services/geminiClient");
const { GeminiQuotaCoordinator } = require("../src/services/geminiQuotaCoordinator");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const { createMatchSummaryService } = require("../src/services/matchSummaryService");
const { createModerationService } = require("../src/services/moderationService");
const { MatchSimulatorService } = require("../src/services/simulatorService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

function dailyQuota429(retryDelay = "72705s") {
  return {
    ok: false,
    status: 429,
    headers: new Map(),
    json: async () => ({
      error: {
        status: "RESOURCE_EXHAUSTED",
        message: "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }],
          },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
        ],
      },
    }),
  };
}

test("Both Commentary Primary and Fallback exhausted: zero repeat Gemini calls, unblocked simulator, rule-based fallback, and accurate metrics", async (t) => {
  await connectDB();
  await Promise.all([
    Ball.init(),
    ChatMessage.init(),
    Commentary.init(),
    Match.init(),
    MatchSummary.init(),
    SequenceCounter.init(),
    User.init(),
  ]);

  const matchId = `qx-${crypto.randomUUID().slice(0, 8)}`;
  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const adminEmail = `qx-adm-${crypto.randomUUID()}@example.com`;
  const admin = await User.create({
    name: "Quota Admin",
    email: adminEmail,
    passwordHash,
    role: "admin",
  });
  const adminCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(admin._id)}`;

  await Match.create({
    ...DEMO_MATCH_TEMPLATE,
    matchId,
    title: "India vs Australia Quota Test",
    currentInnings: 1,
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await Promise.all([
      Ball.deleteMany({ matchId }),
      ChatMessage.deleteMany({ matchId }),
      Commentary.deleteMany({ matchId }),
      Match.deleteOne({ matchId }),
      MatchSummary.deleteMany({ matchId }),
      SequenceCounter.deleteOne({ _id: getCounterKey(matchId) }),
      User.deleteOne({ email: adminEmail }),
    ]);
    await mongoose.disconnect();
  });

  const coord = new GeminiQuotaCoordinator();
  let networkCalls = 0;
  const failoverClient = createCommentaryFailoverClient({
    coordinator: coord,
    getApiKey: () => "primary-key-test",
    getFallbackApiKey: () => "fallback-key-test",
    quotaGroup: "proj-primary",
    fallbackQuotaGroup: "proj-fallback",
    maxRetries: 0,
    logger: { error() {} },
    fetchImpl: async () => {
      networkCalls += 1;
      return dailyQuota429("72705s");
    },
  });

  // 1. First request hits Primary (429 daily_quota 72705s) -> tries Fallback (429 daily_quota 72705s)
  const firstTry = await failoverClient.generateText({ prompt: "ball 1" });
  assert.equal(firstTry.ok, false);
  assert.equal(firstTry.statusCode, 429);
  assert.equal(networkCalls, 2);

  // 2. Subsequent calls must NOT hit network while under 72,705s cooldown!
  const secondTry = await failoverClient.generateText({ prompt: "ball 2" });
  assert.equal(secondTry.ok, false);
  assert.equal(secondTry.cooldownActive, true);
  assert.equal(networkCalls, 2);

  // 3. checkHealth reports bothExhausted: true
  const health = await failoverClient.checkHealth();
  assert.equal(health.available, false);
  assert.equal(health.bothExhausted, true);
  assert.equal(health.quotaCategory, "daily_quota");

  // 4. Credential metrics report independent cooldowns and daily_quota category
  const credMetrics = failoverClient.getCredentialMetrics();
  assert.equal(credMetrics.length, 2);
  assert.equal(credMetrics[0].quotaCategory, "daily_quota");
  assert.equal(credMetrics[1].quotaCategory, "daily_quota");
  assert.ok(credMetrics[0].cooldownRemainingSeconds > 72000);
  assert.ok(credMetrics[1].cooldownRemainingSeconds > 72000);

  // 5. Commentary service + live simulator fast-paths to [Rule-based] with zero AI wait
  const commService = createCommentaryService({
    aiClient: failoverClient,
    eventPublisher: () => {},
    enableRuleBasedFallback: true,
    maxAttempts: 1,
    minIntervalMs: 5000, // Even with 5s pacing, cooldown fast-path skips pacing!
    logger: { error() {} },
  });
  const sim = new MatchSimulatorService();
  sim.setOnBallPersisted(({ ball, match }) => commService.enqueueBall({ ball, match }));

  const t0 = Date.now();
  await sim.step(matchId, { outcomeGenerator: () => ({ runs: 4, extras: 0, extraType: "none", wicket: false }) });
  await sim.step(matchId, { outcomeGenerator: () => ({ runs: 1, extras: 0, extraType: "none", wicket: false }) });
  await commService.waitForIdle(2000);
  assert.ok(Date.now() - t0 < 2500);
  assert.equal(networkCalls, 2); // Still ZERO additional Gemini calls!
  await commService.shutdown();

  const stats = await getCommentaryStatsByMatch(matchId);
  assert.deepEqual(stats, {
    completedCount: 0,
    primaryCount: 0,
    fallbackCount: 0,
    ruleBasedCount: 2,
  });

  // 6. Ask Match keeps deterministic answers working and fails cleanly on AI questions
  const exhaustedClient = createGeminiClient({
    coordinator: new GeminiQuotaCoordinator(),
    quotaGroup: "exhausted-ask",
    getApiKey: () => "ask-key",
    maxRetries: 0,
    fetchImpl: async () => dailyQuota429("72705s"),
    logger: { error() {} },
  });
  const askSvc = createAskMatchService({ aiClient: exhaustedClient });
  const det = await askSvc.answerQuestion({ matchId, question: "What is the current score?" });
  assert.equal(det.source, "deterministic");
  assert.match(det.answer, /5\/0 in 0\.2 overs/);

  await assert.rejects(
    () => askSvc.answerQuestion({ matchId, question: "Analyze the batting momentum." }),
    (err) => err.statusCode === 429 && err.code === "rate_limited",
  );

  // 7. Chat moderation remains fail-closed (503) when Gemini is unavailable
  const modSvc = createModerationService({
    provider: "gemini",
    getApiKey: () => "mod-key",
    fetchImpl: async () => dailyQuota429("72705s"),
    logger: { error() {} },
  });
  const modRes = await modSvc.moderateMessage("Nice shot!");
  assert.equal(modRes.allowed, false);
  assert.equal(modRes.statusCode, 503);

  // 8. Match Summary does not fabricate AI summaries when unavailable
  const sumSvc = createMatchSummaryService({
    aiClient: exhaustedClient,
    logger: { error() {} },
  });
  const sumRes = await sumSvc.generateMilestoneSummary({
    matchId,
    milestoneType: "innings_1",
    cycleNumber: 1,
  });
  assert.equal(sumRes.ok, false);
  assert.equal(sumRes.summary.status, "failed");
  assert.equal(sumRes.summary.summary, "");

  // 9. Admin /api/admin/ai/metrics includes commentaryStatus & cooldownRemainingSeconds
  const diag = getModuleDiagnostics();
  assert.ok(diag.commentaryStatus);
  assert.equal(typeof diag.commentaryStatus.bothExhausted, "boolean");
  assert.ok(["ai_primary", "ai_fallback", "rule_based_only"].includes(diag.commentaryStatus.mode));

  const apiMetrics = await fetch(`${baseUrl}/api/admin/ai/metrics`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(apiMetrics.status, 200);
  const apiBody = await apiMetrics.json();
  assert.ok(apiBody.commentaryStatus);
  assert.equal(typeof apiBody.credentials[0].cooldownRemainingSeconds, "number");
});
