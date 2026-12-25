const { DEFAULT_GEMINI_MODEL, createGeminiClient } = require("./geminiClient");
const {
  resolveQuotaGroup,
  sharedGeminiQuotaCoordinator,
} = require("./geminiQuotaCoordinator");

const MODULE_NAME = "ask_match";
const KEY_ENV_VAR = "ASK_MATCH_GEMINI_API_KEY";
const QUOTA_GROUP_ENV_VAR = "ASK_MATCH_GEMINI_QUOTA_GROUP";
const PROJECT_NUMBER_ENV_VAR = "ASK_MATCH_GEMINI_PROJECT_NUMBER";
const DEFAULT_PRIORITY = 80; // High interactive priority above background commentary.
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_MAX_RETRIES = 1;

function resolveAskMatchGeminiKey() {
  return process.env[KEY_ENV_VAR] || "";
}

function createAskMatchGeminiClient(options = {}) {
  const model =
    options.model ||
    process.env.ASK_MATCH_GEMINI_MODEL ||
    DEFAULT_GEMINI_MODEL;
  const resolved = resolveQuotaGroup({
    explicitQuotaGroup: options.quotaGroup,
    quotaGroupEnvVar: QUOTA_GROUP_ENV_VAR,
    projectNumberEnvVar: PROJECT_NUMBER_ENV_VAR,
    model,
  });

  const client = createGeminiClient({
    moduleName: MODULE_NAME,
    tag: "AskMatchGemini",
    getApiKey: options.getApiKey || resolveAskMatchGeminiKey,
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

const defaultAskMatchGeminiClient = createAskMatchGeminiClient();

module.exports = defaultAskMatchGeminiClient;
module.exports.KEY_ENV_VAR = KEY_ENV_VAR;
module.exports.MODULE_NAME = MODULE_NAME;
module.exports.createAskMatchGeminiClient = createAskMatchGeminiClient;
module.exports.resolveAskMatchGeminiKey = resolveAskMatchGeminiKey;
