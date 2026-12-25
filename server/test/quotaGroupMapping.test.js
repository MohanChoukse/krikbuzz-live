const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createAskMatchGeminiClient } = require("../src/services/askMatchGeminiClient");
const { createChatModerationGeminiClient } = require("../src/services/chatModerationGeminiClient");
const { createCommentaryFailoverClient } = require("../src/services/commentaryGeminiClient");
const {
  DEFAULT_SHARED_QUOTA_GROUP,
  GeminiQuotaCoordinator,
  resolveQuotaGroup,
} = require("../src/services/geminiQuotaCoordinator");
const { createMatchSummaryGeminiClient } = require("../src/services/matchSummaryGeminiClient");

const ok = (text = "OK") => ({
  ok: true,
  status: 200,
  json: async () => ({
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: { totalTokenCount: 12 },
  }),
});

const rateLimited = (retryDelay = "30s") => ({
  ok: false,
  status: 429,
  headers: new Map(),
  json: async () => ({
    error: {
      status: "RESOURCE_EXHAUSTED",
      message: "Quota exceeded.",
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }],
    },
  }),
});

test("resolveQuotaGroup enforces verified project numbers and safe shared fallback", () => {
  const envBackup = { ...process.env };
  try {
    delete process.env.TEST_QG;
    delete process.env.TEST_PN;

    // 1. Unverified key without project number -> shared-gemini-project
    const unverified = resolveQuotaGroup({
      quotaGroupEnvVar: "TEST_QG",
      projectNumberEnvVar: "TEST_PN",
      model: "gemini-3.5-flash-lite",
    });
    assert.equal(unverified.quotaGroup, DEFAULT_SHARED_QUOTA_GROUP);
    assert.equal(unverified.source, "shared_default");
    assert.equal(unverified.projectNumberConfigured, false);

    // 2. Verified Google Cloud Project Number -> project + model quota boundary
    process.env.TEST_PN = "111222333444";
    const byProject = resolveQuotaGroup({
      quotaGroupEnvVar: "TEST_QG",
      projectNumberEnvVar: "TEST_PN",
      model: "gemini-3.5-flash-lite",
    });
    assert.equal(byProject.quotaGroup, "gcp-project-111222333444:gemini-3.5-flash-lite");
    assert.equal(byProject.source, "project_number");
    assert.equal(byProject.projectNumberConfigured, true);

    // 3. Explicit quotaGroup env overrides project number
    process.env.TEST_QG = "custom-verified-group";
    const explicit = resolveQuotaGroup({
      quotaGroupEnvVar: "TEST_QG",
      projectNumberEnvVar: "TEST_PN",
      model: "gemini-3.5-flash-lite",
    });
    assert.equal(explicit.quotaGroup, "custom-verified-group");
    assert.equal(explicit.source, "explicit_quota_group");
  } finally {
    process.env = envBackup;
  }
});

test("independent project numbers isolate 429 cooldowns while same project shares cooldown", async () => {
  const envBackup = { ...process.env };
  const coord = new GeminiQuotaCoordinator();
  const silent = { error() {} };

  try {
    // Assign 5 verified project numbers matching 5 independent Google Cloud projects,
    // except let's test BOTH independent projects AND shared project behavior cleanly!
    process.env.COMMENTARY_GEMINI_PROJECT_NUMBER = "100000000001";
    process.env.COMMENTARY_GEMINI_FALLBACK_PROJECT_NUMBER = "100000000002";
    process.env.ASK_MATCH_GEMINI_PROJECT_NUMBER = "100000000003";
    process.env.CHAT_MODERATION_GEMINI_PROJECT_NUMBER = "100000000004";
    process.env.MATCH_SUMMARY_GEMINI_PROJECT_NUMBER = "100000000005";

    const comm = createCommentaryFailoverClient({
      coordinator: coord,
      getApiKey: () => "key-1",
      getFallbackApiKey: () => "key-2",
      maxRetries: 0,
      logger: silent,
      fetchImpl: async (_u, init) => {
        const key = init.headers["x-goog-api-key"];
        // Primary (project 1) hits 429; Fallback (project 2) succeeds!
        return key === "key-1" ? rateLimited("45s") : ok("Fallback commentary");
      },
    });

    const ask = createAskMatchGeminiClient({
      coordinator: coord,
      getApiKey: () => "key-3",
      maxRetries: 0,
      logger: silent,
      fetchImpl: async () => ok("Ask Match answer"),
    });

    const mod = createChatModerationGeminiClient({
      coordinator: coord,
      getApiKey: () => "key-4",
      maxRetries: 0,
      logger: silent,
      fetchImpl: async () => ok('{"status":"allowed","category":"safe","reason":"ok"}'),
    });

    const sum = createMatchSummaryGeminiClient({
      coordinator: coord,
      getApiKey: () => "key-5",
      maxRetries: 0,
      logger: silent,
      fetchImpl: async () => ok('{"summary":"Match summary","highlights":["h1","h2","h3"]}'),
    });

    // Commentary primary hits 429 -> fails over to Commentary fallback (project 2),
    // and Project 1 enters 45s cooldown.
    const commResult = await comm.generateText({ prompt: "ball 1", dedupeKey: "b1" });
    assert.equal(commResult.ok, true);
    assert.equal(commResult.credentialLabel, "Commentary Fallback");
    assert.ok(coord.getGroupCooldownRemainingMs("gcp-project-100000000001:gemini-3.5-flash-lite") > 0);
    assert.equal(coord.getGroupCooldownRemainingMs("gcp-project-100000000003:gemini-3.5-flash-lite"), 0);

    // Ask Match (project 3), Chat Moderation (project 4), Match Summary (project 5) are NOT blocked!
    const [askRes, modRes, sumRes] = await Promise.all([
      ask.generateText({ prompt: "score?" }),
      mod.generateText({ prompt: "Go India!" }),
      sum.generateText({ prompt: "summarize" }),
    ]);
    assert.equal(askRes.ok, true);
    assert.equal(modRes.ok, true);
    assert.equal(sumRes.ok, true);

    // Now verify two keys in the SAME project number share cooldown!
    process.env.ASK_MATCH_GEMINI_PROJECT_NUMBER = "100000000001";
    const askSameProj = createAskMatchGeminiClient({
      coordinator: coord,
      getApiKey: () => "key-1b",
      maxRetries: 0,
      logger: silent,
      fetchImpl: async () => ok("Should not be called while project 100000000001 is in cooldown"),
    });
    const blockedSame = await askSameProj.generateText({ prompt: "score?" });
    assert.equal(blockedSame.ok, false);
    assert.equal(blockedSame.statusCode, 429);
    assert.equal(blockedSame.cooldownActive, true);
  } finally {
    process.env = envBackup;
  }
});
