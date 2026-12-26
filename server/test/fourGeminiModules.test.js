require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const Ball = require("../src/models/Ball");
const Commentary = require("../src/models/Commentary");
const Match = require("../src/models/Match");
const MatchSummary = require("../src/models/MatchSummary");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const { getModuleDiagnostics } = require("../src/services/aiProvider");
const { createAskMatchGeminiClient } = require("../src/services/askMatchGeminiClient");
const { createAskMatchService } = require("../src/services/askMatchService");
const { createChatModerationGeminiClient } = require("../src/services/chatModerationGeminiClient");
const { createCommentaryGeminiClient } = require("../src/services/commentaryGeminiClient");
const {
  buildRuleBasedFallbackCommentary,
  createCommentaryService,
  getBallCommentaryPriority,
} = require("../src/services/commentaryService");
const { GeminiQuotaCoordinator } = require("../src/services/geminiQuotaCoordinator");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const { createMatchSummaryGeminiClient } = require("../src/services/matchSummaryGeminiClient");
const { createMatchSummaryService } = require("../src/services/matchSummaryService");
const { createModerationService } = require("../src/services/moderationService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

function mockGeminiOk(text, totalTokenCount = 42) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { totalTokenCount },
    }),
  });
}

function mockGeminiHttpError(status, message, retryAfterSec = null) {
  return async () => ({
    ok: false,
    status,
    headers: retryAfterSec ? new Map([["retry-after", String(retryAfterSec)]]) : new Map(),
    json: async () => ({
      error: { status: "ERROR", message },
    }),
  });
}

test("Four dedicated Gemini clients: isolation, shared quota group, priority, circuit breaker, and metrics", async () => {
  const silent = { error: () => {} };
  const coord = new GeminiQuotaCoordinator({ defaultMaxConcurrency: 1 });
  const fakeKeyA = "fake-comm-key-secret-aaa";
  const fakeKeyB = "fake-ask-key-secret-bbb";
  const fakeKeyC = "fake-mod-key-secret-ccc";
  const fakeKeyD = "fake-sum-key-secret-ddd";

  // Put Commentary + Ask Match in the SAME project quota group; Moderation in a SEPARATE group.
  const comm = createCommentaryGeminiClient({
    coordinator: coord,
    quotaGroup: "proj-alpha",
    getApiKey: () => fakeKeyA,
    maxRetries: 0,
    fetchImpl: mockGeminiHttpError(429, `Quota hit with ${fakeKeyA}`, 25),
    logger: silent,
  });
  const ask = createAskMatchGeminiClient({
    coordinator: coord,
    quotaGroup: "proj-alpha",
    getApiKey: () => fakeKeyB,
    maxRetries: 0,
    fetchImpl: mockGeminiOk("Ask OK", 55),
    logger: silent,
  });
  const mod = createChatModerationGeminiClient({
    coordinator: coord,
    quotaGroup: "proj-beta",
    getApiKey: () => fakeKeyC,
    maxRetries: 0,
    fetchImpl: mockGeminiOk('{"status":"allowed","category":"safe","reason":"ok"}', 30),
    logger: silent,
  });
  const sum = createMatchSummaryGeminiClient({
    coordinator: coord,
    quotaGroup: "proj-alpha",
    getApiKey: () => fakeKeyD,
    maxRetries: 1,
    retryBaseDelayMs: 5,
    retryJitterMs: 0,
    fetchImpl: mockGeminiHttpError(503, "Temporary outage"),
    logger: silent,
  });

  // 1. Commentary hits 429 -> shares cooldown with Ask Match in proj-alpha!
  const commRes = await comm.generateText({ prompt: "ball 1" });
  assert.equal(commRes.ok, false);
  assert.equal(commRes.statusCode, 429);
  assert.equal(JSON.stringify(commRes).includes(fakeKeyA), false);

  const askDuringCooldown = await ask.generateText({ prompt: "score?" });
  assert.equal(askDuringCooldown.ok, false);
  assert.equal(askDuringCooldown.statusCode, 429);
  assert.equal(askDuringCooldown.cooldownActive, true);

  // 2. Moderation in separate legitimate quota group proj-beta STILL succeeds!
  const modRes = await mod.generateText({ prompt: "great six" });
  assert.equal(modRes.ok, true);
  assert.equal(modRes.tokensUsed, 30);

  // 3. Verify 503 retry behavior on Summary client (separate group test for non-blocked execution)
  let sumCalls = 0;
  const sumRetryClient = createMatchSummaryGeminiClient({
    coordinator: new GeminiQuotaCoordinator(),
    quotaGroup: "proj-sum-test",
    getApiKey: () => fakeKeyD,
    maxRetries: 1,
    retryBaseDelayMs: 5,
    retryJitterMs: 0,
    fetchImpl: async () => {
      sumCalls += 1;
      return mockGeminiHttpError(503, "Transient 503")();
    },
    logger: silent,
  });
  const sumRes = await sumRetryClient.generateText({ prompt: "summarize" });
  assert.equal(sumRes.ok, false);
  assert.equal(sumRes.statusCode, 503);
  assert.equal(sumCalls, 2); // 1 initial + 1 retry
  void sum;

  // 4. Missing key & invalid key (401) & timeout
  const missing = createCommentaryGeminiClient({
    coordinator: new GeminiQuotaCoordinator(),
    getApiKey: () => "",
    logger: silent,
  });
  assert.equal((await missing.generateText({ prompt: "hi" })).errorCode, "missing_api_key");

  const invalid = createAskMatchGeminiClient({
    coordinator: new GeminiQuotaCoordinator(),
    getApiKey: () => fakeKeyB,
    maxRetries: 0,
    fetchImpl: mockGeminiHttpError(401, `Bad key ${fakeKeyB}`),
    logger: silent,
  });
  const invRes = await invalid.generateText({ prompt: "hi" });
  assert.equal(invRes.errorCode, "invalid_api_key");
  assert.equal(JSON.stringify(invRes).includes(fakeKeyB), false);

  const timeoutClient = createChatModerationGeminiClient({
    coordinator: new GeminiQuotaCoordinator(),
    getApiKey: () => fakeKeyC,
    timeoutMs: 15,
    fetchImpl: async (_u, init) =>
      new Promise((_r, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
      }),
    logger: silent,
  });
  assert.equal((await timeoutClient.generateText({ prompt: "hi" })).errorCode, "timeout");

  // 5. Priority scheduling: moderation (100) runs before commentary (10)
  const prioCoord = new GeminiQuotaCoordinator({ defaultMaxConcurrency: 1 });
  const executionOrder = [];
  let gateRelease;
  const firstGate = new Promise((r) => {
    gateRelease = r;
  });

  const p0 = prioCoord.execute({
    moduleName: "commentary",
    quotaGroup: "g",
    priority: 10,
    task: async () => {
      executionOrder.push("holder");
      await firstGate;
    },
  });
  const pLow = prioCoord.execute({
    moduleName: "commentary",
    quotaGroup: "g",
    priority: 10,
    task: async () => executionOrder.push("commentary"),
  });
  const pHigh = prioCoord.execute({
    moduleName: "chat_moderation",
    quotaGroup: "g",
    priority: 100,
    task: async () => executionOrder.push("moderation"),
  });
  gateRelease();
  await Promise.all([p0, pLow, pHigh]);
  assert.deepEqual(executionOrder, ["holder", "moderation", "commentary"]);

  // 6. Circuit breaker opens after threshold consecutive failures
  const cbCoord = new GeminiQuotaCoordinator();
  const cbClient = createCommentaryGeminiClient({
    coordinator: cbCoord,
    quotaGroup: "cb-g",
    getApiKey: () => fakeKeyA,
    maxRetries: 0,
    circuitFailureThreshold: 2,
    circuitResetMs: 60000,
    fetchImpl: mockGeminiHttpError(500, "boom"),
    logger: silent,
  });
  await cbClient.generateText({ prompt: "1" });
  await cbClient.generateText({ prompt: "2" });
  assert.equal(cbCoord.getCircuitBreakerState("commentary"), "open");
  assert.equal((await cbClient.generateText({ prompt: "3" })).errorCode, "circuit_open");

  // 7. Feature metrics & zero secret leakage
  const mComm = comm.getMetrics();
  assert.equal(mComm.moduleName, "commentary");
  assert.equal(mComm.keyConfigured, true);
  assert.equal(mComm.rateLimit429Count, 1);
  assert.equal(JSON.stringify(mComm).includes(fakeKeyA), false);

  const diag = getModuleDiagnostics();
  assert.equal(diag.modules.length, 4);
  const names = diag.modules.map((m) => m.moduleName).sort();
  assert.deepEqual(names, ["ask_match", "chat_moderation", "commentary", "match_summary"]);
  assert.equal(JSON.stringify(diag).includes(fakeKeyA), false);
});

test("Task 10 feature integration: priority commentary + rule-based fallback, Ask Match cache/deterministic, Moderation fail-closed, MatchSummary, and admin metrics API", async (t) => {
  await connectDB();
  await Promise.all([
    Ball.init(),
    Commentary.init(),
    Match.init(),
    MatchSummary.init(),
    SequenceCounter.init(),
    User.init(),
  ]);

  const matchId = `m4-${crypto.randomUUID().slice(0, 8)}`;
  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const adminEmail = `m4-admin-${crypto.randomUUID()}@example.com`;
  const fanEmail = `m4-fan-${crypto.randomUUID()}@example.com`;
  const [admin, fan] = await User.insertMany([
    { name: "AI Admin", email: adminEmail, passwordHash, role: "admin" },
    { name: "AI Fan", email: fanEmail, passwordHash, role: "fan" },
  ]);
  const adminCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(admin._id)}`;
  const fanCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan._id)}`;

  await Match.create({
    ...DEMO_MATCH_TEMPLATE,
    matchId,
    title: "India vs Australia",
    currentInnings: 1,
    score: 14,
    wickets: 1,
    legalBalls: 3,
    currentOver: "0.3",
    currentRunRate: 28,
    lastSeq: 3,
  });

  await Ball.insertMany([
    { matchId, seq: 1, cycleNumber: 1, innings: 1, over: 0, ball: 1, batter: "Rohit Sharma", bowler: "Mitchell Starc", runs: 4, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 4 },
    { matchId, seq: 2, cycleNumber: 1, innings: 1, over: 0, ball: 2, batter: "Rohit Sharma", bowler: "Mitchell Starc", runs: 6, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 6 },
    { matchId, seq: 3, cycleNumber: 1, innings: 1, over: 0, ball: 3, batter: "Rohit Sharma", bowler: "Mitchell Starc", runs: 0, extras: 0, extraType: "none", wicket: true, wicketType: "bowled", legalDelivery: true, totalRuns: 0 },
  ]);

  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((r) => server.close(r));
    await Promise.all([
      Ball.deleteMany({ matchId }),
      Commentary.deleteMany({ matchId }),
      Match.deleteOne({ matchId }),
      MatchSummary.deleteMany({ matchId }),
      SequenceCounter.deleteOne({ _id: getCounterKey(matchId) }),
      User.deleteMany({ email: { $in: [adminEmail, fanEmail] } }),
    ]);
    await mongoose.disconnect();
  });

  // 1. Admin-only AI metrics endpoint blocks unauth (401) & fan (403), allows admin (200)
  assert.equal((await fetch(`${baseUrl}/api/admin/ai/metrics`)).status, 401);
  assert.equal(
    (await fetch(`${baseUrl}/api/admin/ai/metrics`, { headers: { cookie: fanCookie } })).status,
    403,
  );
  const metricsRes = await fetch(`${baseUrl}/api/admin/ai/metrics`, {
    headers: { cookie: adminCookie },
  });
  const metricsBody = await metricsRes.json();
  assert.equal(metricsRes.status, 200);
  assert.equal(metricsBody.modules.length, 4);
  for (const m of metricsBody.modules) {
    assert.equal(typeof m.keyConfigured, "boolean");
    assert.equal("apiKey" in m, false);
  }
  for (const moduleName of [
    "commentary",
    "ask_match",
    "chat_moderation",
    "match_summary",
  ]) {
    const statusResponse = await fetch(
      `${baseUrl}/api/ai/status?module=${moduleName}`,
    );
    const statusBody = await statusResponse.json();
    assert.equal(statusResponse.status, 200);
    assert.equal(statusBody.ai.moduleName, moduleName);
    assert.equal(typeof statusBody.ai.available, "boolean");
  }
  assert.equal(
    (
      await fetch(`${baseUrl}/api/ai/status?module=unknown`)
    ).status,
    400,
  );

  // 2. Commentary priority ordering + clearly labelled rule-based fallback
  assert.ok(getBallCommentaryPriority({ wicket: true }) > getBallCommentaryPriority({ runs: 6 }));
  assert.ok(getBallCommentaryPriority({ runs: 6 }) > getBallCommentaryPriority({ runs: 4 }));
  assert.ok(getBallCommentaryPriority({ runs: 4 }) > getBallCommentaryPriority({ runs: 0 }));

  const fallbackText = buildRuleBasedFallbackCommentary({
    ball: { over: 0, ball: 3, runs: 0, extras: 0, extraType: "none", wicket: true, wicketType: "bowled" },
    match: { battingTeam: "India", score: 10, wickets: 1, currentOver: "0.3" },
  });
  assert.match(fallbackText, /^\[Rule-based\]/);

  const commSvc = createCommentaryService({
    aiClient: {
      generateText: async () => ({ ok: false, statusCode: 429, errorCode: "rate_limited", retryable: false, message: "busy" }),
    },
    eventPublisher: () => {},
    enableRuleBasedFallback: true,
    maxAttempts: 1,
    minIntervalMs: 0,
    matchIdScope: matchId,
    logger: { error: () => {} },
  });
  await commSvc.start({ recover: false });
  const b3 = await Ball.findOne({ matchId, seq: 3 }).lean();
  await commSvc.enqueueBall({
    ball: { ...b3, id: b3._id.toString() },
    match: { battingTeam: "India", score: 10, wickets: 1, currentOver: "0.3" },
  });
  await commSvc.waitForIdle(2000);
  await commSvc.shutdown();

  const commDoc = await Commentary.findOne({ matchId, seq: 3 }).lean();
  assert.equal(commDoc.status, "pending");
  assert.equal(commDoc.text, ""); // Never fakes AI text!
  assert.equal(commDoc.isFallback, true);
  assert.match(commDoc.fallbackText, /^\[Rule-based\]/);

  // 3. Ask Match deterministic stats (0 AI calls) + TTL cache for repeated complex questions
  let askAiCalls = 0;
  const askSvc = createAskMatchService({
    aiClient: {
      generateText: async () => {
        askAiCalls += 1;
        return { ok: true, text: "India had an explosive start before losing Rohit." };
      },
    },
  });
  const detCrr = await askSvc.answerQuestion({ matchId, question: "What is the current run rate?" });
  assert.equal(detCrr.source, "deterministic");
  assert.equal(askAiCalls, 0);

  const complex1 = await askSvc.answerQuestion({ matchId, question: "Describe the momentum of the innings." });
  const complex2 = await askSvc.answerQuestion({ matchId, question: "Describe the momentum of the innings." });
  assert.equal(complex1.cached, false);
  assert.equal(complex2.cached, true);
  assert.equal(askAiCalls, 1);

  // 4. Moderation failure never allows unmoderated messages (503 fail-closed)
  const modFail = createModerationService({
    provider: "gemini",
    getApiKey: () => "fake-key",
    fetchImpl: mockGeminiHttpError(503, "down"),
    logger: { error: () => {} },
  });
  const modFailRes = await modFail.moderateMessage("Go India!");
  assert.equal(modFailRes.allowed, false);
  assert.equal(modFailRes.statusCode, 503);

  // 5. Match Summary generation, reuse without calling AI again, and honest failure state
  let summaryAiCalls = 0;
  const summarySvc = createMatchSummaryService({
    aiClient: {
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      generateText: async () => {
        summaryAiCalls += 1;
        return {
          ok: true,
          provider: "gemini",
          model: "gemini-3.5-flash-lite",
          text: JSON.stringify({
            summary: "India struck 10 runs before losing Rohit Sharma.",
            highlights: ["Four off ball 1", "Six off ball 2", "Wicket off ball 3"],
            turningPoint: "Bowled dismissal stopped the fast start.",
            topPerformances: "Rohit Sharma scored 10 runs.",
          }),
        };
      },
    },
  });
  const gen1 = await summarySvc.generateMilestoneSummary({
    matchId,
    milestoneType: "innings_1",
    cycleNumber: 1,
  });
  assert.equal(gen1.reused, false);
  assert.equal(gen1.summary.status, "completed");
  assert.equal(gen1.summary.highlights.length, 3);
  assert.equal(summaryAiCalls, 1);

  // Second call reuses persisted summary without calling Gemini again!
  const gen2 = await summarySvc.generateMilestoneSummary({
    matchId,
    milestoneType: "innings_1",
    cycleNumber: 1,
  });
  assert.equal(gen2.reused, true);
  assert.equal(summaryAiCalls, 1);

  let failedSummaryCalls = 0;
  const failedSummarySvc = createMatchSummaryService({
    aiClient: {
      provider: "gemini",
      generateText: async () => {
        failedSummaryCalls += 1;
        return { ok: false, statusCode: 503, errorCode: "provider_error", retryable: true, message: "temporarily unavailable" };
      },
    },
  });
  const failedSummary = await failedSummarySvc.generateMilestoneSummary({
    matchId, milestoneType: "innings_2", cycleNumber: 1,
  });
  assert.equal(failedSummary.ok, false);
  assert.equal(failedSummaryCalls, 1);
  const failedSummaryReused = await failedSummarySvc.generateMilestoneSummary({
    matchId, milestoneType: "innings_2", cycleNumber: 1,
  });
  assert.equal(failedSummaryReused.reused, true);
  assert.equal(failedSummaryCalls, 1);
  await failedSummarySvc.generateMilestoneSummary({
    matchId, milestoneType: "innings_2", cycleNumber: 1, forceRetry: true,
  });
  assert.equal(failedSummaryCalls, 2);

  const listRes = await fetch(`${baseUrl}/api/matches/${matchId}/summaries`);
  const listBody = await listRes.json();
  assert.equal(listRes.status, 200);
  assert.equal(listBody.count, 2);
  assert.ok(listBody.summaries.some((summary) => summary.milestoneType === "innings_1"));
});
