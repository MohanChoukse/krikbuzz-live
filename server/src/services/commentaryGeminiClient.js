const { DEFAULT_GEMINI_MODEL, createGeminiClient } = require("./geminiClient");
const {
  resolveQuotaGroup,
  sharedGeminiQuotaCoordinator,
} = require("./geminiQuotaCoordinator");

const MODULE_NAME = "commentary";
const KEY_ENV_VAR = "COMMENTARY_GEMINI_API_KEY";
const FALLBACK_KEY_ENV_VAR = "COMMENTARY_GEMINI_FALLBACK_API_KEY";
const QUOTA_GROUP_ENV_VAR = "COMMENTARY_GEMINI_QUOTA_GROUP";
const PROJECT_NUMBER_ENV_VAR = "COMMENTARY_GEMINI_PROJECT_NUMBER";
const FALLBACK_QUOTA_GROUP_ENV_VAR = "COMMENTARY_GEMINI_FALLBACK_QUOTA_GROUP";
const FALLBACK_PROJECT_NUMBER_ENV_VAR = "COMMENTARY_GEMINI_FALLBACK_PROJECT_NUMBER";
const DEFAULT_PRIORITY = 10; // Background priority: never starves moderation or Ask Match.
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_RETRIES = 1;

function resolveCommentaryGeminiKey() {
  return process.env[KEY_ENV_VAR] || "";
}

function resolveCommentaryFallbackGeminiKey() {
  return process.env[FALLBACK_KEY_ENV_VAR] || "";
}

function createCommentaryGeminiClient(options = {}) {
  const model =
    options.model ||
    process.env.COMMENTARY_GEMINI_MODEL ||
    DEFAULT_GEMINI_MODEL;
  const resolved = resolveQuotaGroup({
    explicitQuotaGroup: options.quotaGroup,
    quotaGroupEnvVar: options.quotaGroupEnvVar || QUOTA_GROUP_ENV_VAR,
    projectNumberEnvVar: options.projectNumberEnvVar || PROJECT_NUMBER_ENV_VAR,
    model,
  });

  const client = createGeminiClient({
    moduleName: options.moduleName || MODULE_NAME,
    tag: options.tag || "CommentaryGemini",
    getApiKey: options.getApiKey || resolveCommentaryGeminiKey,
    credentialLabel: options.credentialLabel || "Commentary Primary",
    model,
    priority: options.priority ?? DEFAULT_PRIORITY,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
    coordinator: options.coordinator ?? sharedGeminiQuotaCoordinator,
    ...options,
    quotaGroup: resolved.quotaGroup,
  });
  client.quotaGroupSource = resolved.source;
  client.projectNumberConfigured = resolved.projectNumberConfigured;
  return client;
}

// One logical commentary client. The fallback is used only when configured
// in a separately declared quota group; different key text proves nothing.
function createCommentaryFailoverClient(options = {}) {
  const primary = createCommentaryGeminiClient(options);
  const fallbackModel =
    options.fallbackModel ||
    process.env.COMMENTARY_GEMINI_FALLBACK_MODEL ||
    process.env.COMMENTARY_GEMINI_MODEL ||
    DEFAULT_GEMINI_MODEL;
  const fallbackResolved = resolveQuotaGroup({
    explicitQuotaGroup: options.fallbackQuotaGroup,
    quotaGroupEnvVar: FALLBACK_QUOTA_GROUP_ENV_VAR,
    projectNumberEnvVar: FALLBACK_PROJECT_NUMBER_ENV_VAR,
    model: fallbackModel,
  });

  const fallback = createCommentaryGeminiClient({
    ...options,
    moduleName: "commentary_fallback",
    tag: "CommentaryFallbackGemini",
    getApiKey: options.getFallbackApiKey || resolveCommentaryFallbackGeminiKey,
    credentialLabel: "Commentary Fallback",
    model: fallbackModel,
    quotaGroup: fallbackResolved.quotaGroup,
    quotaGroupEnvVar: FALLBACK_QUOTA_GROUP_ENV_VAR,
    projectNumberEnvVar: FALLBACK_PROJECT_NUMBER_ENV_VAR,
  });
  const logicalRequests = new Map();
  async function runLogicalRequest(params = {}) {
    const result = await primary.generateText(params);
    if (result.ok) return { ...result, credentialLabel: "Commentary Primary" };
    if (!result.retryable || ["bad_request", "model_not_found", "invalid_api_key", "forbidden"].includes(result.errorCode)) return result;
    if (primary.quotaGroup === fallback.quotaGroup || !fallback.isKeyConfigured()) return result;
    const backup = await fallback.generateText({ ...params, dedupeKey: params.dedupeKey || null });
    return backup.ok ? { ...backup, credentialLabel: "Commentary Fallback" } : result;
  }
  return {
    ...primary,
    async generateText(params = {}) {
      if (!params.dedupeKey) return runLogicalRequest(params);
      const key = String(params.dedupeKey);
      if (logicalRequests.has(key)) return logicalRequests.get(key);
      const pending = runLogicalRequest(params).finally(() => logicalRequests.delete(key));
      logicalRequests.set(key, pending);
      return pending;
    },
    getCooldownRemainingMs() {
      const primaryCooldown = primary.getCooldownRemainingMs();
      if (primaryCooldown === 0) {
        return 0;
      }
      const canUseFallback =
        fallback.isKeyConfigured() && primary.quotaGroup !== fallback.quotaGroup;
      if (!canUseFallback) {
        return primaryCooldown;
      }
      const fallbackCooldown = fallback.getCooldownRemainingMs();
      if (fallbackCooldown === 0) {
        return 0;
      }
      return Math.min(primaryCooldown, fallbackCooldown);
    },
    async checkHealth() {
      const primaryHealth = await primary.checkHealth();
      const canUseFallback =
        fallback.isKeyConfigured() && primary.quotaGroup !== fallback.quotaGroup;
      const fallbackHealth = canUseFallback ? await fallback.checkHealth() : null;

      if (primaryHealth.available) {
        return {
          ...primaryHealth,
          activeCredential: "Commentary Primary",
          primaryAvailable: true,
          fallbackConfigured: fallback.isKeyConfigured(),
          fallbackAvailable: Boolean(fallbackHealth?.available),
        };
      }

      if (canUseFallback && fallbackHealth && fallbackHealth.available) {
        return {
          ...fallbackHealth,
          available: true,
          activeCredential: "Commentary Fallback",
          primaryAvailable: false,
          primaryErrorCode: primaryHealth.errorCode || null,
          fallbackConfigured: true,
          fallbackAvailable: true,
          errorCode: null,
          message: "Commentary Primary is limited; Commentary Fallback is active.",
        };
      }

      const bothExhausted =
        !primaryHealth.available &&
        (!canUseFallback || !fallbackHealth?.available);
      const primaryQuota = primary.getMetrics().lastQuotaCategory || null;
      const fallbackQuota = fallback.getMetrics().lastQuotaCategory || null;

      return {
        ...primaryHealth,
        activeCredential: null,
        primaryAvailable: false,
        fallbackConfigured: fallback.isKeyConfigured(),
        fallbackAvailable: false,
        bothExhausted,
        quotaCategory: primaryQuota || fallbackQuota || null,
        message: bothExhausted && fallback.isKeyConfigured()
          ? "Both Commentary Primary and Commentary Fallback are rate-limited. Rule-based commentary is active."
          : primaryHealth.message,
      };
    },
    getCredentialMetrics() {
      const pMetrics = primary.getMetrics();
      const fMetrics = fallback.getMetrics();
      const pCooldownMs = primary.getCooldownRemainingMs();
      const fCooldownMs = fallback.getCooldownRemainingMs();
      return [
        {
          label: "Commentary Primary",
          configured: primary.isKeyConfigured(),
          health: pMetrics.circuitBreakerState,
          quotaGroup: primary.quotaGroup,
          quotaGroupSource: primary.quotaGroupSource,
          projectNumberConfigured: primary.projectNumberConfigured,
          cooldownRemainingMs: pCooldownMs,
          cooldownRemainingSeconds: pCooldownMs > 0 ? Math.ceil(pCooldownMs / 1000) : 0,
          quotaCategory: primary.getCooldownMetadata().quotaCategory || pMetrics.lastQuotaCategory || null,
          ...pMetrics,
        },
        {
          label: "Commentary Fallback",
          configured: fallback.isKeyConfigured(),
          health: fMetrics.circuitBreakerState,
          quotaGroup: fallback.quotaGroup,
          quotaGroupSource: fallbackResolved.source,
          projectNumberConfigured: fallbackResolved.projectNumberConfigured,
          cooldownRemainingMs: fCooldownMs,
          cooldownRemainingSeconds: fCooldownMs > 0 ? Math.ceil(fCooldownMs / 1000) : 0,
          quotaCategory: fallback.getCooldownMetadata().quotaCategory || fMetrics.lastQuotaCategory || null,
          ...fMetrics,
        },
      ];
    },
    getCommentaryQuotaStatus() {
      const credentials = this.getCredentialMetrics();
      const primaryStatus = credentials[0];
      const fallbackStatus = credentials[1];
      const primaryExhausted = primaryStatus.cooldownRemainingMs > 0;
      const fallbackExhausted = fallbackStatus.configured && fallbackStatus.cooldownRemainingMs > 0;
      const fallbackUsable = fallbackStatus.configured &&
        fallbackStatus.quotaGroup !== primaryStatus.quotaGroup && !fallbackExhausted;
      const bothExhausted = primaryExhausted && !fallbackUsable;
      return {
        primary: { exhausted: primaryExhausted, cooldownRemainingMs: primaryStatus.cooldownRemainingMs, quotaCategory: primaryStatus.quotaCategory },
        fallback: { configured: fallbackStatus.configured, exhausted: fallbackExhausted, cooldownRemainingMs: fallbackStatus.cooldownRemainingMs, quotaCategory: fallbackStatus.quotaCategory },
        bothExhausted,
        mode: bothExhausted ? "rule_based_only" : primaryExhausted ? "ai_fallback" : "ai_primary",
        reason: bothExhausted ? "both_commentary_credentials_quota_limited" : null,
      };
    },
  };
}

const defaultCommentaryGeminiClient = createCommentaryFailoverClient();

module.exports = defaultCommentaryGeminiClient;
module.exports.FALLBACK_KEY_ENV_VAR = FALLBACK_KEY_ENV_VAR;
module.exports.KEY_ENV_VAR = KEY_ENV_VAR;
module.exports.MODULE_NAME = MODULE_NAME;
module.exports.createCommentaryGeminiClient = createCommentaryGeminiClient;
module.exports.createCommentaryFailoverClient = createCommentaryFailoverClient;
module.exports.resolveCommentaryFallbackGeminiKey = resolveCommentaryFallbackGeminiKey;
module.exports.resolveCommentaryGeminiKey = resolveCommentaryGeminiKey;
