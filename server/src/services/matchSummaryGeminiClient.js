const { DEFAULT_GEMINI_MODEL, createGeminiClient } = require("./geminiClient");
const {
  resolveQuotaGroup,
  sharedGeminiQuotaCoordinator,
} = require("./geminiQuotaCoordinator");

const MODULE_NAME = "match_summary";
const KEY_ENV_VAR = "MATCH_SUMMARY_GEMINI_API_KEY";
const QUOTA_GROUP_ENV_VAR = "MATCH_SUMMARY_GEMINI_QUOTA_GROUP";
const PROJECT_NUMBER_ENV_VAR = "MATCH_SUMMARY_GEMINI_PROJECT_NUMBER";
const DEFAULT_PRIORITY = 40; // Milestone priority: above ball commentary, below interactive chat/ask.
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RETRIES = 1;

function resolveMatchSummaryGeminiKey() {
  return process.env[KEY_ENV_VAR] || "";
}

function createMatchSummaryGeminiClient(options = {}) {
  const model =
    options.model ||
    process.env.MATCH_SUMMARY_GEMINI_MODEL ||
    DEFAULT_GEMINI_MODEL;
  const resolved = resolveQuotaGroup({
    explicitQuotaGroup: options.quotaGroup,
    quotaGroupEnvVar: QUOTA_GROUP_ENV_VAR,
    projectNumberEnvVar: PROJECT_NUMBER_ENV_VAR,
    model,
  });

  const client = createGeminiClient({
    moduleName: MODULE_NAME,
    tag: "MatchSummaryGemini",
    getApiKey: options.getApiKey || resolveMatchSummaryGeminiKey,
    model,
    quotaGroup: resolved.quotaGroup,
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

const defaultMatchSummaryGeminiClient = createMatchSummaryGeminiClient();

module.exports = defaultMatchSummaryGeminiClient;
module.exports.KEY_ENV_VAR = KEY_ENV_VAR;
module.exports.MODULE_NAME = MODULE_NAME;
module.exports.createMatchSummaryGeminiClient = createMatchSummaryGeminiClient;
module.exports.resolveMatchSummaryGeminiKey = resolveMatchSummaryGeminiKey;
