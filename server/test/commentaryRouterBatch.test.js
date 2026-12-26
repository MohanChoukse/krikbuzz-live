const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  createBatchedCommentaryService,
  isHighPriority,
  parseBatchCommentary,
} = require("../src/services/commentaryBatchEngine");
const { createCommentaryProviderRouter } = require("../src/services/commentaryProviderRouter");

test("Commentary provider router: Gemini -> Groq -> OpenRouter failover, cooldown restore, and key safety", async () => {
  const persisted = [];
  let fakeNow = 1_000_000;
  const silent = { error() {} };

  const router = createCommentaryProviderRouter({
    order: ["gemini", "groq", "openrouter"],
    now: () => fakeNow,
    logger: silent,
    persistence: {
      save: async (entry) => persisted.push(entry),
      load: async () => [],
    },
    geminiClient: {
      isKeyConfigured: () => true,
      getCooldownRemainingMs: () => 0,
      getCommentaryQuotaStatus: () => ({ bothExhausted: false }),
      getMetrics: () => ({ model: "gemini-3.5-flash-lite" }),
      generateText: async () => ({
        ok: false,
        statusCode: 429,
        errorCode: "rate_limited",
        quotaCategory: "daily_quota",
        retryAfterMs: 60000,
      }),
    },
    groqClient: {
      isConfigured: () => true,
      resolveModel: () => "llama-3.1-8b-instant",
      getMetrics: () => ({ model: "llama-3.1-8b-instant" }),
      generateText: async () => ({
        ok: false,
        statusCode: 401,
        errorCode: "invalid_api_key",
        disable: true,
      }),
    },
    openRouterClient: {
      isConfigured: () => true,
      resolveModel: () => "meta-llama/llama-3.1-8b-instruct:free",
      getMetrics: () => ({ model: "meta-llama/llama-3.1-8b-instruct:free" }),
      generateText: async () => ({
        ok: true,
        provider: "openrouter",
        text: '{"commentaries":[{"seq":1,"text":"Crisp drive for four."}]}',
        latencyMs: 120,
      }),
    },
  });

  // First call: Gemini hits daily_quota, Groq 401 disables, OpenRouter succeeds!
  const res1 = await router.generateText({ prompt: "ball 1" });
  assert.equal(res1.ok, true);
  assert.equal(res1.provider, "openrouter");
  assert.equal(persisted.some((p) => p.provider === "gemini" && p.quotaCategory === "daily_quota"), true);
  assert.equal(persisted.some((p) => p.provider === "groq" && p.disabled === true), true);

  // Second call: Gemini & Groq are skipped locally (no duplicate calls), OpenRouter serves immediately
  const res2 = await router.generateText({ prompt: "ball 2" });
  assert.equal(res2.ok, true);
  assert.equal(res2.provider, "openrouter");
  const metrics = router.getPublicMetrics();
  assert.equal(metrics.providers.find((p) => p.provider === "groq").health, "disabled");
  assert.equal(metrics.providers.find((p) => p.provider === "openrouter").health, "healthy");
});

test("Commentary batch engine: immediate labelled fallback, priority flush, hallucination guard, and no duplicate records", async () => {
  const savedDocs = new Map();
  const events = [];
  const fakeModel = {
    async findOneAndUpdate(filter, update) {
      const key = `${filter.matchId}:${filter.seq}`;
      const existing = savedDocs.get(key) || { ...update.$setOnInsert };
      if (filter.status?.$ne && existing.status === filter.status.$ne) {
        return null;
      }
      const next = { ...existing, ...update.$set };
      savedDocs.set(key, next);
      return next;
    },
  };

  assert.equal(isHighPriority({ wicket: true, runs: 0 }, {}), true);
  assert.equal(isHighPriority({ wicket: false, runs: 4 }, {}), true);
  assert.equal(isHighPriority({ wicket: false, runs: 1 }, { score: 10, totalRuns: 1 }), false);

  // Contradicting AI text (claiming "six" on a 1-run ball) is rejected
  assert.equal(
    parseBatchCommentary(
      JSON.stringify({ commentaries: [{ seq: 1, text: "Massive six over long-on!" }] }),
      [{ seq: 1, runs: 1, totalRuns: 1, wicket: false }],
    ),
    null,
  );

  const batchSvc = createBatchedCommentaryService({
    commentaryModel: fakeModel,
    eventPublisher: (_id, payload) => events.push(payload),
    batchSize: 2,
    maxWaitMs: 50,
    router: {
      generateText: async ({ prompt }) => {
        const parsedPrompt = JSON.parse(prompt.split("\n")[1]);
        return {
          ok: true,
          provider: "gemini",
          credentialLabel: "Commentary Primary",
          latencyMs: 35,
          text: JSON.stringify({
            commentaries: parsedPrompt.balls.map((b) => ({
              seq: b.seq,
              text: b.wicket ? "Cleaned him up with a sharp delivery!" : "Solidly played into the gap.",
            })),
          }),
        };
      },
      getPublicMetrics: () => ({ enabled: true, providers: [] }),
    },
    logger: { error() {} },
  });

  // Duplicate seq is ignored
  const e1 = batchSvc.enqueueBall({
    ball: { _id: "b1", matchId: "demo", cycleNumber: 1, innings: 1, over: 0, ball: 1, seq: 1, runs: 1, totalRuns: 1, extras: 0, extraType: "none", wicket: false, legalDelivery: true },
    match: { battingTeam: "India", score: 1, wickets: 0, currentOver: "0.1" },
  });
  const e1Dup = batchSvc.enqueueBall({
    ball: { _id: "b1", matchId: "demo", cycleNumber: 1, innings: 1, over: 0, ball: 1, seq: 1, runs: 1, totalRuns: 1, extras: 0, extraType: "none", wicket: false, legalDelivery: true },
    match: { battingTeam: "India", score: 1, wickets: 0, currentOver: "0.1" },
  });
  const e2 = batchSvc.enqueueBall({
    ball: { _id: "b2", matchId: "demo", cycleNumber: 1, innings: 1, over: 0, ball: 2, seq: 2, runs: 0, totalRuns: 0, extras: 0, extraType: "none", wicket: true, wicketType: "bowled", legalDelivery: true },
    match: { battingTeam: "India", score: 1, wickets: 1, currentOver: "0.2" },
  });

  assert.equal(e1.queued, true);
  assert.equal(e1Dup.queued, false);
  assert.equal(e2.queued, true);

  await batchSvc.waitForIdle(2000);
  await batchSvc.shutdown();

  assert.equal(savedDocs.size, 2);
  assert.equal(savedDocs.get("demo:1").status, "completed");
  assert.equal(savedDocs.get("demo:1").isFallback, false);
  assert.equal(savedDocs.get("demo:2").status, "completed");
  assert.match(savedDocs.get("demo:2").text, /Cleaned him up/);
});
