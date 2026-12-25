const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  classifyRateLimit,
  getRateLimitCooldownMs,
  getRateLimitCooldownInfo,
  parseRetryAfterMs,
  createGeminiClient,
} = require("../src/services/geminiClient");
const { GeminiQuotaCoordinator } = require("../src/services/geminiQuotaCoordinator");
const { hasUnsupportedNumericClaims } = require("../src/services/aiGrounding");
const { createCommentaryGeminiClient } = require("../src/services/commentaryGeminiClient");
const { resolveAskMatchGeminiKey } = require("../src/services/askMatchGeminiClient");
const { resolveMatchSummaryGeminiKey } = require("../src/services/matchSummaryGeminiClient");
const { resolveChatModerationGeminiKey } = require("../src/services/chatModerationGeminiClient");
const {
  resolveCommentaryFallbackGeminiKey,
  resolveCommentaryGeminiKey,
} = require("../src/services/commentaryGeminiClient");

test("429 parsing keeps the longer Retry-After or Google RetryInfo value", () => {
  const response = { headers: new Map([["retry-after", "30"]]) };
  const payload = { error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "761s" }] } };
  assert.equal(parseRetryAfterMs(response, payload, 0), 761000);
  assert.equal(parseRetryAfterMs({ headers: new Map([["retry-after", "900"]]) }, payload, 0), 900000);
  assert.equal(parseRetryAfterMs({ headers: new Map() }, payload, 0), 761000);
});

test("AI answers reject numeric claims absent from verified facts", () => {
  const facts = { score: 14, wickets: 1, runRate: 7 };
  assert.equal(hasUnsupportedNumericClaims("They are 14/1 at 7 runs per over.", facts), false);
  assert.equal(hasUnsupportedNumericClaims("They are 99/1 at 7 runs per over.", facts), true);
});

test("429 classification distinguishes daily, token, and request quota errors", () => {
  assert.equal(classifyRateLimit({ error: { details: [{ quotaId: "GenerateRequestsPerDayPerProject" }] } }), "daily_quota");
  assert.equal(classifyRateLimit({ error: { message: "Input tokens per minute exceeded" } }), "token_rate_limit");
  assert.equal(classifyRateLimit({ error: { message: "Requests per minute exceeded" } }), "request_rate_limit");
  assert.equal(getRateLimitCooldownMs(null, { error: { details: [{ quotaId: "RequestsPerDayPerProject" }] } }, 15000, 0), 3600000);
  assert.equal(getRateLimitCooldownMs(null, {}, 15000, 0), 15000);
  assert.deepEqual(
    getRateLimitCooldownInfo(
      { headers: new Map([["retry-after", "77760"]]) },
      { error: { details: [{ quotaId: "RequestsPerDayPerProject" }] } },
      15000,
      0,
    ),
    {
      retryAfterMs: 77760000,
      cooldownSource: "provider",
      quotaCategory: "daily_quota",
    },
  );
  assert.equal(
    getRateLimitCooldownMs(
      null,
      { error: { details: [{ quotaId: "RequestsPerDayPerProject" }] } },
      15000,
      0,
    ),
    3600000,
  );
});

test("provider cooldowns longer than 24 hours are not shortened", () => {
  const retryDelay = "90000s";
  const result = parseRetryAfterMs(
    { headers: new Map() },
    {
      error: {
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.RetryInfo",
            retryDelay,
          },
        ],
      },
    },
    0,
  );
  assert.equal(result, 90000000);
});

test("shared quota cooldown preserves a 761-second provider delay without another request", async () => {
  let now = 0;
  let calls = 0;
  const coordinator = new GeminiQuotaCoordinator({ now: () => now });
  const client = createGeminiClient({
    moduleName: "long-cooldown",
    quotaGroup: "shared-test-project",
    coordinator,
    getApiKey: () => "test-key",
    maxRetries: 0,
    now: () => now,
    logger: { error() {} },
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: false,
        status: 429,
        headers: new Map([["retry-after", "30"]]),
        json: async () => ({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "761s" }] } }),
      };
    },
  });
  const first = await client.generateText({ prompt: "probe" });
  assert.equal(first.retryAfterMs, 761000);
  assert.equal(first.cooldownSource, "provider");
  assert.equal(first.quotaCategory, "rate_limit_unknown");
  now += 600000;
  const second = await client.generateText({ prompt: "same project" });
  assert.equal(second.cooldownActive, true);
  assert.equal(second.retryAfterMs, 161000);
  assert.equal(second.cooldownSource, "provider");
  assert.equal(calls, 1);
});

test("commentary budget is enforced per module and replenishes on the next UTC day", async () => {
  let now = Date.UTC(2026, 11, 25, 12);
  let calls = 0;
  const coordinator = new GeminiQuotaCoordinator({ now: () => now });
  const client = createCommentaryGeminiClient({
    coordinator,
    quotaGroup: "budget-project",
    dailyRequestBudget: 1,
    getApiKey: () => "test-key",
    maxRetries: 0,
    now: () => now,
    logger: { error() {} },
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "A delivery defended." }] } }] }) };
    },
  });
  assert.equal((await client.generateText({ prompt: "ball 1" })).ok, true);
  assert.equal((await client.generateText({ prompt: "ball 2" })).errorCode, "daily_budget_exhausted");
  assert.equal(client.getMetrics().dailyRequestsRemaining, 0);
  now = Date.UTC(2026, 11, 26, 0);
  assert.equal((await client.generateText({ prompt: "next day" })).ok, true);
  assert.equal(calls, 2);
});

test("coordinator bounds queue wait and reports deduplication", async () => {
  const coordinator = new GeminiQuotaCoordinator({ defaultMaxConcurrency: 1, queueTimeoutMs: 15 });
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const first = coordinator.execute({
    moduleName: "queue-test",
    quotaGroup: "queue-group",
    priority: 1,
    dedupeKey: "first",
    task: async () => { started(); await gate; return "done"; },
  });
  await startedPromise;
  const duplicate = coordinator.execute({
    moduleName: "queue-test", quotaGroup: "queue-group", priority: 1,
    dedupeKey: "first", task: async () => "should not run",
  });
  const queued = coordinator.execute({
    moduleName: "queued-module", quotaGroup: "queue-group", priority: 1,
    task: async () => "too late",
  });
  const timeout = await queued;
  assert.equal(timeout.errorCode, "queue_timeout");
  release();
  assert.equal(await first, "done");
  assert.equal(await duplicate, "done");
  assert.equal(coordinator.getModuleMetrics("queue-test").deduplicatedRequests, 1);
  assert.equal(coordinator.getModuleMetrics("queued-module").queueTimeoutCount, 1);
});

test("the five credential resolvers read only their explicit variables", () => {
  const entries = {
    COMMENTARY_GEMINI_API_KEY: "test-commentary",
    COMMENTARY_GEMINI_FALLBACK_API_KEY: "test-commentary-fallback",
    ASK_MATCH_GEMINI_API_KEY: "test-ask",
    MATCH_SUMMARY_GEMINI_API_KEY: "test-summary",
    CHAT_MODERATION_GEMINI_API_KEY: "test-moderation",
    GEMINI_API_KEY: "generic-must-not-be-used",
  };
  const previous = Object.fromEntries(Object.keys(entries).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, entries);
    assert.equal(resolveCommentaryGeminiKey(), entries.COMMENTARY_GEMINI_API_KEY);
    assert.equal(resolveCommentaryFallbackGeminiKey(), entries.COMMENTARY_GEMINI_FALLBACK_API_KEY);
    assert.equal(resolveAskMatchGeminiKey(), entries.ASK_MATCH_GEMINI_API_KEY);
    assert.equal(resolveMatchSummaryGeminiKey(), entries.MATCH_SUMMARY_GEMINI_API_KEY);
    assert.equal(resolveChatModerationGeminiKey(), entries.CHAT_MODERATION_GEMINI_API_KEY);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
