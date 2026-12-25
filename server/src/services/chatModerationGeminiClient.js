const { DEFAULT_GEMINI_MODEL, createGeminiClient } = require("./geminiClient");
const {
  resolveQuotaGroup,
  sharedGeminiQuotaCoordinator,
} = require("./geminiQuotaCoordinator");

const MODULE_NAME = "chat_moderation";
const KEY_ENV_VAR = "CHAT_MODERATION_GEMINI_API_KEY";
const QUOTA_GROUP_ENV_VAR = "CHAT_MODERATION_GEMINI_QUOTA_GROUP";
const PROJECT_NUMBER_ENV_VAR = "CHAT_MODERATION_GEMINI_PROJECT_NUMBER";
const DEFAULT_PRIORITY = 100; // Highest priority: fail-closed moderation must never wait on commentary.
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_RETRIES = 0; // Fast fail-closed response rather than blocking chat requests.

function resolveChatModerationGeminiKey() {
  return process.env[KEY_ENV_VAR] || "";
}

function createChatModerationGeminiClient(options = {}) {
  const model =
    options.model ||
    process.env.CHAT_MODERATION_GEMINI_MODEL ||
    DEFAULT_GEMINI_MODEL;
  const resolved = resolveQuotaGroup({
    explicitQuotaGroup: options.quotaGroup,
    quotaGroupEnvVar: QUOTA_GROUP_ENV_VAR,
    projectNumberEnvVar: PROJECT_NUMBER_ENV_VAR,
    model,
  });

  const client = createGeminiClient({
    moduleName: MODULE_NAME,
    tag: "ChatModerationGemini",
    getApiKey: options.getApiKey || resolveChatModerationGeminiKey,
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

const defaultChatModerationGeminiClient = createChatModerationGeminiClient();

module.exports = defaultChatModerationGeminiClient;
module.exports.KEY_ENV_VAR = KEY_ENV_VAR;
module.exports.MODULE_NAME = MODULE_NAME;
module.exports.createChatModerationGeminiClient = createChatModerationGeminiClient;
module.exports.resolveChatModerationGeminiKey = resolveChatModerationGeminiKey;
