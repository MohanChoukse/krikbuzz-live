const askMatchGeminiClient = require("./askMatchGeminiClient");
const chatModerationGeminiClient = require("./chatModerationGeminiClient");
const commentaryGeminiClient = require("./commentaryGeminiClient");
const matchSummaryGeminiClient = require("./matchSummaryGeminiClient");
const { sharedGeminiQuotaCoordinator } = require("./geminiQuotaCoordinator");

const MODULE_DEFINITIONS = {
  commentary: { moduleName: "commentary", keyEnv: "COMMENTARY_GEMINI_API_KEY", client: commentaryGeminiClient },
  ask_match: { moduleName: "ask_match", keyEnv: "ASK_MATCH_GEMINI_API_KEY", client: askMatchGeminiClient },
  match_summary: { moduleName: "match_summary", keyEnv: "MATCH_SUMMARY_GEMINI_API_KEY", client: matchSummaryGeminiClient },
  chat_moderation: { moduleName: "chat_moderation", keyEnv: "CHAT_MODERATION_GEMINI_API_KEY", client: chatModerationGeminiClient },
};

function resolveAIProvider() { return "gemini"; }
function getDedicatedGeminiClient(moduleName) { return MODULE_DEFINITIONS[moduleName]?.client || null; }
function createAIProviderClient({ moduleName } = {}) {
  const client = getDedicatedGeminiClient(moduleName);
  if (!client) {
    throw new RangeError(`Unsupported AI module: ${moduleName || "(missing)"}`);
  }
  return client;
}
async function getAIHealthStatus({ moduleName = "commentary" } = {}) {
  const client = createAIProviderClient({ moduleName });
  return { ...(await client.checkHealth()), checkedAt: new Date().toISOString() };
}
function getModuleDiagnostics({ extraQueueSizes = {} } = {}) {
  const modules = Object.values(MODULE_DEFINITIONS).map((def) => {
    const metrics = def.client.getMetrics();
    return {
      moduleName: def.moduleName,
      provider: "gemini",
      keyConfigured: def.client.isKeyConfigured(),
      quotaGroup: metrics.quotaGroup,
      model: metrics.model,
      requestsMade: metrics.requestsMade,
      successfulRequests: metrics.successfulRequests,
      failedRequests: metrics.failedRequests,
      rateLimit429Count: metrics.rateLimit429Count,
      timeoutCount: metrics.timeoutCount || 0,
      queueTimeoutCount: metrics.queueTimeoutCount || 0,
      averageQueueWaitMs: metrics.averageQueueWaitMs || 0,
      deduplicatedRequests: metrics.deduplicatedRequests || 0,
      lastCooldownSource: metrics.lastCooldownSource || null,
      lastQuotaCategory: metrics.lastQuotaCategory || null,
      lastErrorCategory: metrics.lastErrorCategory || null,
      lastErrorAt: metrics.lastErrorAt || null,
      averageLatencyMs: metrics.averageLatencyMs,
      totalTokensUsed: metrics.totalTokensUsed,
      dailyRequestBudget: metrics.dailyRequestBudget,
      dailyRequestsUsed: metrics.dailyRequestsUsed,
      dailyRequestsRemaining: metrics.dailyRequestsRemaining,
      dailyBudgetDeniedCount: metrics.dailyBudgetDeniedCount || 0,
      queueSize: (metrics.queueSize || 0) + (Number(extraQueueSizes[def.moduleName]) || 0),
      lastSuccessfulRequestAt: metrics.lastSuccessfulRequestAt,
      circuitBreakerState: metrics.circuitBreakerState,
    };
  });
  const credentials = [
    ...commentaryGeminiClient.getCredentialMetrics(),
    ...[MODULE_DEFINITIONS.ask_match, MODULE_DEFINITIONS.match_summary, MODULE_DEFINITIONS.chat_moderation].map((def) => {
      const m = def.client.getMetrics();
      const label = { ask_match: "Ask Match", match_summary: "Match Summary", chat_moderation: "Chat Moderation" }[def.moduleName];
      return {
        label,
        environmentVariable: def.keyEnv,
        configured: def.client.isKeyConfigured(),
        health: m.health || m.circuitBreakerState,
        quotaGroup: m.quotaGroup,
        quotaGroupSource: def.client.quotaGroupSource || "shared_default",
        projectNumberConfigured: Boolean(def.client.projectNumberConfigured),
        cooldownRemainingMs: def.client.getCooldownRemainingMs(),
        cooldownSource: m.lastCooldownSource || null,
        quotaCategory: m.lastQuotaCategory || null,
        ...m,
      };
    }),
  ].map(({ label, environmentVariable, model, configured, health, quotaGroup, quotaGroupSource, projectNumberConfigured, cooldownRemainingMs, circuitBreakerState, successfulRequests, failedRequests, rateLimit429Count, timeoutCount, queueTimeoutCount, averageQueueWaitMs, deduplicatedRequests, lastErrorCategory, lastErrorAt, cooldownSource, quotaCategory, averageLatencyMs, lastSuccessfulRequestAt, totalTokensUsed, dailyRequestBudget, dailyRequestsUsed, dailyRequestsRemaining, dailyBudgetDeniedCount }) => ({
    label, environmentVariable, model, configured, health: health || circuitBreakerState || "closed", quotaGroup, quotaGroupSource: quotaGroupSource || "shared_default", projectNumberConfigured: Boolean(projectNumberConfigured), cooldownRemainingMs: cooldownRemainingMs || 0, cooldownRemainingSeconds: cooldownRemainingMs > 0 ? Math.ceil(cooldownRemainingMs / 1000) : 0, successfulRequests, failedRequests, rateLimit429Count, timeoutCount: timeoutCount || 0, queueTimeoutCount: queueTimeoutCount || 0, averageQueueWaitMs: averageQueueWaitMs || 0, deduplicatedRequests: deduplicatedRequests || 0, lastErrorCategory: lastErrorCategory || null, lastErrorAt: lastErrorAt || null, cooldownSource: cooldownSource || null, quotaCategory: quotaCategory || null, averageLatencyMs, lastSuccessfulRequestAt, totalTokensUsed, dailyRequestBudget: dailyRequestBudget ?? null, dailyRequestsUsed: dailyRequestsUsed || 0, dailyRequestsRemaining: dailyRequestsRemaining ?? null, dailyBudgetDeniedCount: dailyBudgetDeniedCount || 0,
  }));

  const primaryCred = credentials.find((c) => c.label === "Commentary Primary");
  const fallbackCred = credentials.find((c) => c.label === "Commentary Fallback");
  const primaryExhausted = Boolean(
    primaryCred && (primaryCred.cooldownRemainingMs > 0 || primaryCred.health === "open"),
  );
  const fallbackUsable = Boolean(
    fallbackCred &&
      fallbackCred.configured &&
      fallbackCred.quotaGroup !== primaryCred?.quotaGroup &&
      fallbackCred.cooldownRemainingMs === 0 &&
      fallbackCred.health !== "open",
  );
  const bothExhausted = primaryExhausted && !fallbackUsable;
  const commentaryStatus = {
    primaryExhausted,
    fallbackExhausted: Boolean(
      fallbackCred &&
        fallbackCred.configured &&
        (fallbackCred.cooldownRemainingMs > 0 || fallbackCred.health === "open"),
    ),
    bothExhausted,
    mode: !primaryExhausted
      ? "ai_primary"
      : fallbackUsable
        ? "ai_fallback"
        : "rule_based_only",
    reason: bothExhausted ? "commentary_credentials_quota_limited" : null,
    primaryCooldownRemainingMs: primaryCred?.cooldownRemainingMs || 0,
    fallbackCooldownRemainingMs: fallbackCred?.cooldownRemainingMs || 0,
    primaryQuotaStatus: primaryExhausted ? "quota_limited" : "available",
    fallbackQuotaStatus: fallbackCred?.cooldownRemainingMs > 0
      ? "quota_limited"
      : fallbackCred?.configured ? "available" : "not_configured",
  };

  return {
    checkedAt: new Date().toISOString(),
    quotaNote: "Keys in the same Google project share project level quotas. Separate quota groups must be explicitly configured for verified independent projects.",
    commentaryStatus,
    modules,
    credentials,
    quotaGroups: sharedGeminiQuotaCoordinator.getQuotaGroupSummaries(),
  };
}

module.exports = { DEFAULT_AI_PROVIDER: "gemini", MODULE_DEFINITIONS, SUPPORTED_AI_PROVIDERS: ["gemini"], createAIProviderClient, getAIHealthStatus, getDedicatedGeminiClient, getModuleDiagnostics, resolveAIProvider };
