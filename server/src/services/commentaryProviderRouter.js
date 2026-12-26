const crypto = require("node:crypto");
const ProviderCooldownState = require("../models/ProviderCooldownState");
const commentaryGeminiClient = require("./commentaryGeminiClient");
const {
  createGroqCommentaryClient,
  createOpenRouterCommentaryClient,
} = require("./commentaryOpenAICompatibleClient");

const PROVIDERS = ["gemini", "groq", "openrouter"];
const DAILY_COOLDOWN_FALLBACK_MS = 6 * 60 * 60 * 1000;
const RATE_COOLDOWN_FALLBACK_MS = 15000;
const CIRCUIT_COOLDOWN_MS = 30000;
const CIRCUIT_THRESHOLD = 3;

function fingerprint(value) {
  if (!value) return "";
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16);
}

function resolveProviderOrder(override) {
  if (Array.isArray(override) && override.length > 0) {
    return [...new Set(override.map((item) => String(item).toLowerCase()).filter((item) => PROVIDERS.includes(item)))];
  }
  const raw = process.env.COMMENTARY_PROVIDER_ORDER || "gemini,groq,openrouter";
  const parsed = [...new Set(
    raw.split(",").map((item) => item.trim().toLowerCase()).filter((item) => PROVIDERS.includes(item)),
  )];
  return parsed.length > 0 ? parsed : [...PROVIDERS];
}

function aiEnabled() {
  return String(process.env.COMMENTARY_AI_ENABLED || "true").toLowerCase() !== "false";
}

function createCommentaryProviderRouter({
  order,
  geminiClient = commentaryGeminiClient,
  groqClient = createGroqCommentaryClient(),
  openRouterClient = createOpenRouterCommentaryClient(),
  persistence,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const clients = { gemini: geminiClient, groq: groqClient, openrouter: openRouterClient };
  const state = Object.fromEntries(PROVIDERS.map((id) => [id, {
    cooldownUntil: 0,
    disabled: false,
    disabledFingerprint: "",
    consecutiveTransientFailures: 0,
    lastErrorCategory: null,
    lastSuccessAt: null,
    healthy: false,
    requestsMade: 0,
    successfulRequests: 0,
    failedRequests: 0,
    rateLimit429Count: 0,
  }]));
  let selectedProvider = null;

  function modelFor(id) {
    if (id === "gemini") return clients.gemini.getMetrics?.().model || "gemini";
    return clients[id].resolveModel?.() || clients[id].getMetrics?.().model || id;
  }

  function keyFingerprint(id) {
    if (id === "gemini") {
      const configured = clients.gemini.isKeyConfigured?.();
      return configured ? "gemini-configured" : "";
    }
    const key = id === "groq" ? process.env.GROQ_API_KEY : process.env.OPENROUTER_API_KEY;
    return fingerprint(typeof key === "string" ? key.trim() : "");
  }

  function isConfigured(id) {
    if (id === "gemini") return Boolean(clients.gemini.isKeyConfigured?.());
    return Boolean(clients[id].isConfigured?.());
  }

  function gate(id) {
    const current = state[id];
    const currentFingerprint = keyFingerprint(id);
    if (current.disabled && current.disabledFingerprint && current.disabledFingerprint !== currentFingerprint) {
      current.disabled = false;
      current.disabledFingerprint = "";
    }
    if (!isConfigured(id)) {
      const missingModel = id !== "gemini" && Boolean(
        (id === "groq" ? process.env.GROQ_API_KEY : process.env.OPENROUTER_API_KEY) || "",
      ).valueOf && !(clients[id].resolveModel?.());
      return { usable: false, reason: missingModel ? "missing_model" : "not_configured" };
    }
    if (current.disabled) return { usable: false, reason: "disabled" };
    const geminiCooldown = id === "gemini" && typeof clients.gemini.getCooldownRemainingMs === "function"
      ? clients.gemini.getCooldownRemainingMs()
      : 0;
    const localCooldown = Math.max(0, current.cooldownUntil - now());
    if (geminiCooldown > 0 || localCooldown > 0) {
      return { usable: false, reason: "cooldown" };
    }
    const quota = id === "gemini" ? clients.gemini.getCommentaryQuotaStatus?.() : null;
    if (quota?.bothExhausted) return { usable: false, reason: "daily_quota_exhausted" };
    return { usable: true, reason: null };
  }

  async function persist(id, extra = {}) {
    const entry = {
      provider: id,
      model: modelFor(id),
      quotaCategory: extra.quotaCategory || null,
      cooldownSource: extra.cooldownSource || null,
      cooldownUntil: state[id].cooldownUntil > 0 ? new Date(state[id].cooldownUntil) : null,
      disabled: state[id].disabled,
      keyFingerprint: state[id].disabledFingerprint || keyFingerprint(id) || null,
      lastErrorCategory: state[id].lastErrorCategory,
      lastHttpStatus: extra.lastHttpStatus || null,
    };
    try {
      if (persistence?.save) {
        await persistence.save(entry);
        return;
      }
      await ProviderCooldownState.findOneAndUpdate(
        { provider: entry.provider, model: entry.model },
        { $set: entry },
        { upsert: true, runValidators: true },
      );
    } catch (error) {
      logger.error(`[CommentaryRouter] Cooldown persist failed: ${error?.name || "Error"}`);
    }
  }

  async function coolDown(id, delayMs, category) {
    const until = now() + Math.max(0, delayMs || 0);
    if (until > state[id].cooldownUntil) state[id].cooldownUntil = until;
    state[id].lastErrorCategory = category;
    await persist(id, { quotaCategory: category, cooldownSource: "provider", lastHttpStatus: 429 });
  }

  function applyFailure(id, result) {
    const current = state[id];
    current.failedRequests += 1;
    current.lastErrorCategory = result.errorCode || "ai_error";
    current.healthy = false;
    if (result.errorCode === "rate_limited" || result.errorCode === "daily_quota_exhausted" || result.statusCode === 429) {
      current.rateLimit429Count += 1;
    }
    if (result.disable || ["invalid_api_key", "forbidden", "model_not_found", "payment_required"].includes(result.errorCode)) {
      current.disabled = true;
      current.disabledFingerprint = keyFingerprint(id);
      return persist(id, { lastHttpStatus: result.statusCode || 401, cooldownSource: "disabled" });
    }
    if (result.quotaCategory === "daily_quota" || result.errorCode === "daily_quota_exhausted") {
      return coolDown(id, result.retryAfterMs || DAILY_COOLDOWN_FALLBACK_MS, "daily_quota");
    }
    if (result.errorCode === "rate_limited" || result.statusCode === 429) {
      return coolDown(id, result.retryAfterMs || RATE_COOLDOWN_FALLBACK_MS, "rate");
    }
    if (["timeout", "network_error", "server_error"].includes(result.errorCode)) {
      current.consecutiveTransientFailures += 1;
      if (current.consecutiveTransientFailures >= CIRCUIT_THRESHOLD) {
        return coolDown(id, result.retryAfterMs || CIRCUIT_COOLDOWN_MS, "circuit_open");
      }
    }
    return Promise.resolve();
  }

  async function generateText({ systemInstruction, prompt, jsonMode = true } = {}) {
    if (!aiEnabled()) {
      return { ok: false, errorCode: "ai_disabled", retryable: false, provider: null, attempts: [] };
    }
    await restore();
    const attempts = [];
    for (const id of resolveProviderOrder(order)) {
      const decision = gate(id);
      if (!decision.usable) {
        attempts.push({
          provider: id,
          errorCode: decision.reason,
          skipped: true,
          retryAfterMs:
            decision.reason === "cooldown"
              ? Math.max(0, state[id].cooldownUntil - now())
              : 0,
        });
        continue;
      }
      state[id].requestsMade += 1;
      let result;
      try {
        result = await clients[id].generateText({
          systemInstruction,
          prompt,
          temperature: 0.3,
          maxOutputTokens: 700,
          jsonMode,
        });
      } catch (error) {
        result = { ok: false, errorCode: "network_error", retryable: true };
        logger.error(`[CommentaryRouter:${id}] ${error?.name || "Error"}`);
      }
      if (result?.ok && typeof result.text === "string" && result.text.trim()) {
        state[id].successfulRequests += 1;
        state[id].consecutiveTransientFailures = 0;
        state[id].lastErrorCategory = null;
        state[id].healthy = true;
        state[id].lastSuccessAt = new Date(now()).toISOString();
        selectedProvider = id;
        return {
          ok: true,
          provider: id,
          credentialLabel: result.credentialLabel || (id === "gemini" ? "Commentary Primary" : null),
          text: result.text,
          latencyMs: result.latencyMs || null,
          attempts,
        };
      }
      const failure = result || { ok: false, errorCode: "empty_response" };
      if (failure.quotaCategory === "daily_quota" && failure.errorCode === "rate_limited") {
        failure.errorCode = "daily_quota_exhausted";
      }
      attempts.push({
        provider: id,
        errorCode: failure.errorCode || "ai_error",
        skipped: false,
        retryable: Boolean(failure.retryable),
        retryAfterMs: Number(failure.retryAfterMs) || 0,
        statusCode: failure.statusCode || null,
      });
      await applyFailure(id, failure);
    }
    const cooldownMs = getPublicMetrics().providers.reduce(
      (largest, provider) => Math.max(largest, provider.cooldownRemainingMs),
      0,
    );
    return {
      ok: false,
      provider: null,
      errorCode: "all_providers_unavailable",
      retryable: attempts.every((attempt) => attempt.skipped) ||
        attempts.some((attempt) => attempt.retryable),
      retryAfterMs: Math.max(
        cooldownMs,
        ...attempts.map((attempt) => Number(attempt.retryAfterMs) || 0),
      ),
      attempts,
    };
  }

  async function restore() {
    const nowMs = now();
    let entries = [];
    try {
      entries = persistence?.load
        ? await persistence.load(nowMs)
        : await ProviderCooldownState.find({
          $or: [
            { cooldownUntil: { $gt: new Date(nowMs) } },
            { disabled: true },
          ],
        }).lean();
    } catch (error) {
      logger.error(`[CommentaryRouter] Cooldown restore failed: ${error?.name || "Error"}`);
      return 0;
    }
    let restored = 0;
    for (const entry of entries) {
      if (!state[entry.provider]) continue;
      const currentFingerprint = keyFingerprint(entry.provider);
      if (entry.disabled && entry.keyFingerprint && entry.keyFingerprint === currentFingerprint) {
        state[entry.provider].disabled = true;
        state[entry.provider].disabledFingerprint = entry.keyFingerprint;
        restored += 1;
      }
      const until = entry.cooldownUntil ? new Date(entry.cooldownUntil).getTime() : 0;
      if (until > nowMs) {
        state[entry.provider].cooldownUntil = Math.max(state[entry.provider].cooldownUntil, until);
        state[entry.provider].lastErrorCategory = entry.quotaCategory || entry.lastErrorCategory || null;
        restored += 1;
      }
    }
    return restored;
  }

  function getPublicMetrics() {
    return {
      enabled: aiEnabled(),
      order: resolveProviderOrder(order),
      selectedProvider,
      providers: PROVIDERS.map((id) => {
        const decision = gate(id);
        const cooldownRemainingMs = Math.max(
          0,
          state[id].cooldownUntil - now(),
          id === "gemini" && typeof clients.gemini.getCooldownRemainingMs === "function"
            ? clients.gemini.getCooldownRemainingMs()
            : 0,
        );
        let health = "unconfigured";
        if (isConfigured(id)) health = "unverified";
        if (state[id].healthy) health = "healthy";
        if (cooldownRemainingMs > 0) health = "cooldown";
        if (state[id].disabled) health = "disabled";
        if (!decision.usable && decision.reason === "not_configured") health = "unconfigured";
        if (!decision.usable && decision.reason === "missing_model") health = "missing_model";
        return {
          provider: id,
          configured: isConfigured(id),
          model: isConfigured(id) ? modelFor(id) : null,
          health,
          cooldownRemainingMs,
          lastErrorCategory: state[id].lastErrorCategory,
          requestsMade: state[id].requestsMade,
          successfulRequests: state[id].successfulRequests,
          failedRequests: state[id].failedRequests,
          rateLimit429Count: state[id].rateLimit429Count,
          lastSuccessfulRequestAt: state[id].lastSuccessAt,
        };
      }),
    };
  }

  return { generateText, getPublicMetrics, restore };
}

const defaultCommentaryProviderRouter = createCommentaryProviderRouter();

async function restoreCommentaryProviderCooldowns() {
  return defaultCommentaryProviderRouter.restore();
}

module.exports = defaultCommentaryProviderRouter;
module.exports.createCommentaryProviderRouter = createCommentaryProviderRouter;
module.exports.restoreCommentaryProviderCooldowns = restoreCommentaryProviderCooldowns;
module.exports.fingerprint = fingerprint;
