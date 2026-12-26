const {
  DEFAULT_SHARED_QUOTA_GROUP,
  sharedGeminiQuotaCoordinator,
} = require("./geminiQuotaCoordinator");

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_API_VERSION = "v1beta";
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 15000;
const DAILY_QUOTA_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_RETRY_AFTER_MS = Number.MAX_SAFE_INTEGER;
const MIN_RETRY_AFTER_MS = 1000;

// Legacy per-model cooldown map kept for backwards-compatible direct createGeminiClient() tests.
const sharedCooldownUntilByModel = new Map();

function describeHttpErrorCategory(status) {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "invalid_api_key";
    case 403:
      return "forbidden";
    case 404:
      return "model_not_found";
    case 429:
      return "rate_limited";
    default:
      return status >= 500 ? "provider_error" : "unavailable";
  }
}

function sanitizeErrorText(text, apiKey) {
  let cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (apiKey && typeof apiKey === "string" && apiKey.trim().length > 0) {
    cleaned = cleaned.split(apiKey.trim()).join("[REDACTED]");
  }
  cleaned = cleaned.replace(/([?&]key=)[^&\s]+/gi, "$1[REDACTED]");
  return cleaned.slice(0, 240);
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

function clampRetryMs(ms) {
  const normalized = Number(ms);
  if (!Number.isFinite(normalized)) {
    return MAX_RETRY_AFTER_MS;
  }
  return Math.min(
    MAX_RETRY_AFTER_MS,
    Math.max(MIN_RETRY_AFTER_MS, Math.round(normalized)),
  );
}

/**
 * Parses retry delay from HTTP `Retry-After` header (seconds or HTTP-date),
 * Google's `error.details[].retryDelay` ("44s" / "44.8s"), or message text.
 */
function parseRetryAfterMs(response, errorPayload, nowMs = Date.now()) {
  const retryDelays = [];
  const headerVal =
    response?.headers && typeof response.headers.get === "function"
      ? response.headers.get("retry-after")
      : null;

  if (headerVal && typeof headerVal === "string") {
    const trimmed = headerVal.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      retryDelays.push(Number(trimmed) * 1000);
    } else {
      const parsedDate = Date.parse(trimmed);
      if (!Number.isNaN(parsedDate)) {
        const diff = parsedDate - nowMs;
        if (diff > 0) {
          retryDelays.push(diff);
        }
      }
    }
  }

  const details = Array.isArray(errorPayload?.error?.details)
    ? errorPayload.error.details
    : [];
  for (const detail of details) {
    if (
      typeof detail?.["@type"] === "string" &&
      detail["@type"].endsWith("RetryInfo") &&
      typeof detail.retryDelay === "string"
    ) {
      const match = detail.retryDelay.match(/^(\d+(?:\.\d+)?)s$/i);
      if (match) {
        retryDelays.push(Number(match[1]) * 1000);
      }
    }
  }

  const message =
    typeof errorPayload?.error?.message === "string"
      ? errorPayload.error.message
      : "";
  const msgMatch = message.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (msgMatch) {
    retryDelays.push(Number(msgMatch[1]) * 1000);
  }

  return retryDelays.length ? clampRetryMs(Math.max(...retryDelays)) : null;
}

function classifyRateLimit(errorPayload) {
  const details = JSON.stringify(errorPayload?.error?.details || []).toLowerCase();
  const message = String(errorPayload?.error?.message || "").toLowerCase();
  const evidence = `${details} ${message}`.replace(/[^a-z0-9]+/g, "");
  if (/perday|dailyquota|requestsperday|requestperday/.test(evidence)) return "daily_quota";
  if (/tokensperminute|tokenperminute|inputtokensperminute|outputtokensperminute/.test(evidence)) return "token_rate_limit";
  if (/perminute|requestsperminute|requestperminute|rpm/.test(evidence)) return "request_rate_limit";
  return "rate_limit_unknown";
}

function getRateLimitCooldownMs(response, errorPayload, fallbackMs, nowMs = Date.now()) {
  const providerDelay = parseRetryAfterMs(response, errorPayload, nowMs);
  if (providerDelay) return providerDelay;
  return classifyRateLimit(errorPayload) === "daily_quota"
    ? DAILY_QUOTA_COOLDOWN_MS
    : clampRetryMs(fallbackMs);
}

function getRateLimitCooldownInfo(
  response,
  errorPayload,
  fallbackMs,
  nowMs = Date.now(),
) {
  const quotaCategory = classifyRateLimit(errorPayload);
  const providerDelay = parseRetryAfterMs(response, errorPayload, nowMs);
  if (providerDelay !== null) {
    return {
      retryAfterMs: providerDelay,
      cooldownSource: "provider",
      quotaCategory,
    };
  }

  return {
    retryAfterMs:
      quotaCategory === "daily_quota"
        ? DAILY_QUOTA_COOLDOWN_MS
        : clampRetryMs(fallbackMs),
    cooldownSource: "local_fallback",
    quotaCategory,
  };
}

function resetSharedCooldowns() {
  sharedCooldownUntilByModel.clear();
  sharedGeminiQuotaCoordinator.reset();
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Low-level reusable Gemini Developer API HTTP client.
 * Dedicated feature clients (commentary, ask_match, chat_moderation, match_summary)
 * wrap this with independent env keys, quota groups, priorities, timeouts, and metrics.
 */
function createGeminiClient({
  moduleName,
  quotaGroup = DEFAULT_SHARED_QUOTA_GROUP,
  priority = 50,
  coordinator = null,
  dailyRequestBudget = null,
  getApiKey = () => "",
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = 0,
  retryBaseDelayMs = 800,
  retryJitterMs = 250,
  defaultRateLimitCooldownMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  cooldownStore = sharedCooldownUntilByModel,
  circuitFailureThreshold = 5,
  circuitResetMs = 30000,
  now = () => Date.now(),
  random = Math.random,
  logger = console,
  tag = "Gemini",
  credentialLabel = null,
} = {}) {
  const effectiveModuleName = moduleName || tag.toLowerCase();
  const safeCredentialLabel = credentialLabel || effectiveModuleName;
  const endpointPath = `/${GEMINI_API_VERSION}/models/${encodeURIComponent(model)}:generateContent`;
  const endpointUrl = `${GEMINI_API_ORIGIN}${endpointPath}`;
  let invalidCredential = false;
  let invalidCredentialValue = null;

  // Optional local metrics tracker when no shared coordinator is attached.
  const localMetrics = {
    requestsMade: 0,
    successfulRequests: 0,
    failedRequests: 0,
    rateLimit429Count: 0,
    totalLatencyMs: 0,
    totalTokensUsed: 0,
    lastSuccessfulRequestAt: null,
  };

  if (coordinator) {
    coordinator.registerModule({
      moduleName: effectiveModuleName,
      quotaGroup,
      priority,
      circuitFailureThreshold,
      circuitResetMs,
      dailyRequestBudget,
    });
  }

  function isKeyConfigured() {
    const key = getApiKey();
    return typeof key === "string" && key.trim().length > 0;
  }

  function getCooldownRemainingMs() {
    if (coordinator) {
      return Math.max(
        coordinator.getGroupCooldownRemainingMs(quotaGroup),
        coordinator.getCredentialCooldown(safeCredentialLabel, quotaGroup, model).remainingMs,
      );
    }
    const until = cooldownStore.get(model) || 0;
    const remaining = until - now();
    return remaining > 0 ? remaining : 0;
  }

  function getCooldownMetadata() {
    if (!coordinator) return { quotaCategory: null, cooldownSource: null };
    const credential = coordinator.getCredentialCooldown(safeCredentialLabel, quotaGroup, model);
    if (credential.remainingMs > 0) {
      return { quotaCategory: credential.quotaCategory, cooldownSource: credential.cooldownSource };
    }
    return coordinator.getGroupCooldownMetadata(quotaGroup);
  }

  function setCooldown(delayMs) {
    if (coordinator) {
      coordinator.setGroupCooldown(quotaGroup, delayMs);
      return;
    }
    const until = now() + clampRetryMs(delayMs);
    const current = cooldownStore.get(model) || 0;
    if (until > current) {
      cooldownStore.set(model, until);
    }
  }

  function recordOutcome(info) {
    if (coordinator) {
      coordinator.recordOutcome(effectiveModuleName, info);
      return;
    }
    localMetrics.totalLatencyMs += Math.max(0, Number(info.latencyMs) || 0);
    if (info.ok) {
      localMetrics.successfulRequests += 1;
      localMetrics.totalTokensUsed += Math.max(0, Number(info.tokensUsed) || 0);
      localMetrics.lastSuccessfulRequestAt = new Date(now()).toISOString();
    } else {
      localMetrics.failedRequests += 1;
      if (info.is429) {
        localMetrics.rateLimit429Count += 1;
      }
    }
  }

  async function executeSingleAttempt({
    apiKey,
    prompt,
    systemInstruction,
    temperature,
    maxOutputTokens,
    responseMimeType,
  }) {
    const startedAt = now();
    if (coordinator) {
      coordinator.recordAttemptStart(effectiveModuleName);
    } else {
      localMetrics.requestsMade += 1;
    }

    const body = {
      contents: [
        {
          role: "user",
          parts: [{ text: String(prompt || "") }],
        },
      ],
      generationConfig: {
        temperature,
        maxOutputTokens,
        ...(responseMimeType ? { responseMimeType } : {}),
      },
    };

    if (systemInstruction) {
      body.systemInstruction = {
        parts: [{ text: String(systemInstruction) }],
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(endpointUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey.trim(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const latencyMs = Math.max(0, now() - startedAt);

      if (!response.ok) {
        let errorPayload = null;
        try {
          errorPayload = await response.json();
        } catch {
          errorPayload = null;
        }
        const errorCode = describeHttpErrorCategory(response.status);
        if (response.status === 401 || response.status === 403) {
          invalidCredential = true;
          invalidCredentialValue = apiKey.trim();
        }
        const safeMessage = sanitizeErrorText(
          errorPayload?.error?.message || "Provider request failed.",
          apiKey,
        );
        const cooldownInfo =
          response.status === 429
            ? getRateLimitCooldownInfo(
                response,
                errorPayload,
                defaultRateLimitCooldownMs,
                now(),
              )
            : null;
        const quotaCategory = cooldownInfo?.quotaCategory || null;
        const retryAfterMs = cooldownInfo?.retryAfterMs ?? null;
        const cooldownSource = cooldownInfo?.cooldownSource || null;
        const retryAfterSeconds = retryAfterMs
          ? Math.max(1, Math.ceil(retryAfterMs / 1000))
          : null;

        if (response.status === 429 && retryAfterMs && coordinator) {
          const { persistCredentialCooldown } = require("./geminiQuotaPersistence");
          try {
            await coordinator.setCredentialCooldown(
              { credentialLabel: safeCredentialLabel, quotaGroup, model, retryAfterMs, quotaCategory, cooldownSource },
              persistCredentialCooldown,
            );
          } catch (persistenceError) {
            logger.error(`[${tag}] Quota cooldown persistence failed.`, {
              module: effectiveModuleName,
              model,
              error: persistenceError?.name || "Error",
            });
          }
        } else if (response.status === 429 && retryAfterMs && !coordinator) {
          setCooldown(retryAfterMs);
        }

        recordOutcome({
          ok: false,
          latencyMs,
          is429: response.status === 429,
          retryAfterMs,
          errorCode,
          errorCategory: quotaCategory || errorCode,
          cooldownSource,
        });

        logger.error(`[${tag}] Gemini HTTP error: ${response.status}`, {
          module: effectiveModuleName,
          status: response.status,
          errorCode,
          ...(quotaCategory ? { quotaCategory } : {}),
          ...(cooldownSource ? { cooldownSource } : {}),
          model,
          endpointPath,
          latencyMs,
          ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
          message: safeMessage,
        });

        return {
          ok: false,
          provider: "gemini",
          moduleName: effectiveModuleName,
          statusCode: response.status === 429 ? 429 : 503,
          errorCode,
          retryable: isRetryableStatus(response.status),
          retryAfterMs,
          retryAfterSeconds,
          ...(quotaCategory ? { quotaCategory } : {}),
          ...(cooldownSource ? { cooldownSource } : {}),
          latencyMs,
          message:
            response.status === 429
              ? `AI service is busy right now. Please try again in ${retryAfterSeconds}s.`
              : "AI service is temporarily unavailable. Please try again shortly.",
        };
      }

      if (!coordinator) {
        cooldownStore.delete(model);
      }

      let data;
      try {
        data = await response.json();
      } catch {
        recordOutcome({ ok: false, latencyMs });
        return {
          ok: false,
          provider: "gemini",
          moduleName: effectiveModuleName,
          statusCode: 503,
          errorCode: "invalid_response",
          retryable: true,
          retryAfterMs: null,
          retryAfterSeconds: null,
          latencyMs,
          message: "AI service returned an invalid response. Please try again.",
        };
      }

      const rawText =
        data?.candidates?.[0]?.content?.parts
          ?.map((part) => (typeof part.text === "string" ? part.text : ""))
          .join("") || "";
      const text = rawText.trim();
      const tokensUsed = Number(data?.usageMetadata?.totalTokenCount) || 0;

      if (!text) {
        recordOutcome({ ok: false, latencyMs });
        logger.error(`[${tag}] Gemini returned empty text.`, {
          module: effectiveModuleName,
          model,
          endpointPath,
          latencyMs,
        });
        return {
          ok: false,
          provider: "gemini",
          moduleName: effectiveModuleName,
          statusCode: 503,
          errorCode: "empty_response",
          retryable: true,
          retryAfterMs: null,
          retryAfterSeconds: null,
          latencyMs,
          message: "AI service returned an empty response. Please try again.",
        };
      }

      let cleanText = rawText.replace(/\s+/g, " ").trim();
      if (apiKey && typeof apiKey === "string" && apiKey.trim().length > 0) {
        cleanText = cleanText.split(apiKey.trim()).join("[REDACTED]");
      }
      cleanText = cleanText
        .replace(/([?&]key=)[^&\s]+/gi, "$1[REDACTED]")
        .slice(0, 600);

      recordOutcome({ ok: true, latencyMs, tokensUsed });

      return {
        ok: true,
        provider: "gemini",
        moduleName: effectiveModuleName,
        text: cleanText,
        model,
        latencyMs,
        tokensUsed,
      };
    } catch (error) {
      const latencyMs = Math.max(0, now() - startedAt);
      const isTimeout = error?.name === "AbortError";
      recordOutcome({ ok: false, latencyMs, errorCode: isTimeout ? "timeout" : "network_error" });

      logger.error(
        `[${tag}] Request failed safely: ${isTimeout ? "TimeoutError" : error?.name || "Error"}`,
        {
          module: effectiveModuleName,
          model,
          endpointPath,
          timeout: isTimeout,
          latencyMs,
          message: sanitizeErrorText(error?.message || "Request failed", apiKey),
        },
      );
      return {
        ok: false,
        provider: "gemini",
        moduleName: effectiveModuleName,
        statusCode: 503,
        errorCode: isTimeout ? "timeout" : "network_error",
        retryable: true,
        retryAfterMs: null,
        retryAfterSeconds: null,
        latencyMs,
        message: "AI service is temporarily unavailable. Please try again shortly.",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function runWithGuards({
    prompt,
    systemInstruction,
    temperature = 0.2,
    maxOutputTokens = 160,
    responseMimeType,
  }) {
    const apiKey = getApiKey();
    if (invalidCredential && apiKey?.trim() !== invalidCredentialValue) {
      invalidCredential = false;
      invalidCredentialValue = null;
    }
    if (!apiKey || typeof apiKey !== "string" || apiKey.trim().length === 0) {
      logger.error(`[${tag}] Gemini API key is not configured.`, {
        module: effectiveModuleName,
        model,
        endpointPath,
      });
      return {
        ok: false,
        provider: "gemini",
        moduleName: effectiveModuleName,
        statusCode: 503,
        errorCode: "missing_api_key",
        retryable: false,
        retryAfterMs: null,
        retryAfterSeconds: null,
        message: "AI service is temporarily unavailable.",
      };
    }

    if (invalidCredential) {
      return {
        ok: false, provider: "gemini", moduleName: effectiveModuleName,
        statusCode: 503, errorCode: "invalid_api_key", retryable: false,
        retryAfterMs: null, retryAfterSeconds: null,
        message: "AI service credentials are unavailable.",
      };
    }

    // Circuit breaker guard
    if (coordinator) {
      const cbState = coordinator.getCircuitBreakerState(effectiveModuleName);
      if (cbState === "open") {
        return {
          ok: false,
          provider: "gemini",
          moduleName: effectiveModuleName,
          statusCode: 503,
          errorCode: "circuit_open",
          retryable: true,
          retryAfterMs: null,
          retryAfterSeconds: null,
          message: "AI service is temporarily paused after repeated errors. Please try again shortly.",
        };
      }
    }

    const credentialCooldown = coordinator?.getCredentialCooldown(
      safeCredentialLabel,
      quotaGroup,
      model,
    );
    if (credentialCooldown?.remainingMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(credentialCooldown.remainingMs / 1000));
      return {
        ok: false,
        provider: "gemini",
        moduleName: effectiveModuleName,
        statusCode: 429,
        errorCode: "rate_limited",
        retryable: true,
        retryAfterMs: credentialCooldown.remainingMs,
        retryAfterSeconds,
        quotaCategory: credentialCooldown.quotaCategory,
        cooldownSource: credentialCooldown.cooldownSource,
        cooldownActive: true,
        message: `AI credential is temporarily rate-limited. Please try again in ${retryAfterSeconds}s.`,
      };
    }

    // Shared cooldown guard (prevents retry storms across modules in the same project quota group)
    const remainingCooldownMs = getCooldownRemainingMs();
    if (remainingCooldownMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(remainingCooldownMs / 1000));
      return {
        ok: false,
        provider: "gemini",
        moduleName: effectiveModuleName,
        statusCode: 429,
        errorCode: "rate_limited",
        retryable: true,
        retryAfterMs: remainingCooldownMs,
        retryAfterSeconds,
        quotaCategory: coordinator?.getGroupCooldownMetadata(quotaGroup)?.quotaCategory || null,
        cooldownSource: coordinator?.getGroupCooldownMetadata(quotaGroup)?.cooldownSource || null,
        cooldownActive: true,
        message: `AI service is temporarily rate-limited. Please try again in ${retryAfterSeconds}s.`,
      };
    }

    let lastResult = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (coordinator && !coordinator.tryConsumeDailyRequest(effectiveModuleName)) {
        return {
          ok: false,
          provider: "gemini",
          moduleName: effectiveModuleName,
          statusCode: 503,
          errorCode: "daily_budget_exhausted",
          retryable: false,
          retryAfterMs: null,
          retryAfterSeconds: null,
          message: "AI request budget is exhausted for today.",
        };
      }
      lastResult = await executeSingleAttempt({
        apiKey,
        prompt,
        systemInstruction,
        temperature,
        maxOutputTokens,
        responseMimeType,
      });

      if (lastResult.ok || !lastResult.retryable || lastResult.errorCode === "rate_limited") {
        return lastResult;
      }

      if (attempt < maxRetries) {
        const delay =
          retryBaseDelayMs * 2 ** attempt +
          Math.floor(Math.max(0, random()) * Math.max(0, retryJitterMs));
        await sleepMs(delay);
      }
    }

    return lastResult;
  }

  async function generateText(params = {}) {
    if (coordinator) {
      return coordinator.execute({
        moduleName: effectiveModuleName,
        quotaGroup,
        priority,
        dedupeKey: params.dedupeKey || null,
        task: () => coordinator.executeCredentialExclusive(
          safeCredentialLabel,
          quotaGroup,
          model,
          () => runWithGuards(params),
        ),
      });
    }
    return runWithGuards(params);
  }

  function getMetrics() {
    const key = getApiKey();
    if (invalidCredential && key?.trim() !== invalidCredentialValue) {
      invalidCredential = false;
      invalidCredentialValue = null;
    }
    if (coordinator) {
      return {
        ...coordinator.getModuleMetrics(effectiveModuleName),
        provider: "gemini",
        model,
        keyConfigured: isKeyConfigured(),
        health: invalidCredential ? "unauthorized" : "ready",
      };
    }
    const totalCompleted = localMetrics.successfulRequests + localMetrics.failedRequests;
    return {
      moduleName: effectiveModuleName,
      provider: "gemini",
      quotaGroup,
      model,
      keyConfigured: isKeyConfigured(),
      health: invalidCredential ? "unauthorized" : "ready",
      requestsMade: localMetrics.requestsMade,
      successfulRequests: localMetrics.successfulRequests,
      failedRequests: localMetrics.failedRequests,
      rateLimit429Count: localMetrics.rateLimit429Count,
      averageLatencyMs:
        totalCompleted > 0 ? Math.round(localMetrics.totalLatencyMs / totalCompleted) : 0,
      totalTokensUsed: localMetrics.totalTokensUsed,
      queueSize: 0,
      lastSuccessfulRequestAt: localMetrics.lastSuccessfulRequestAt,
      circuitBreakerState: "closed",
    };
  }

  async function checkHealth() {
    const currentKey = getApiKey();
    if (invalidCredential && currentKey?.trim() !== invalidCredentialValue) {
      invalidCredential = false;
      invalidCredentialValue = null;
    }
    const keyConfigured = isKeyConfigured();
    const cooldownMs = getCooldownRemainingMs();
    const cooldownMetadata =
      coordinator &&
      typeof coordinator.getGroupCooldownMetadata === "function"
        ? coordinator.getGroupCooldownMetadata(quotaGroup)
        : { cooldownSource: null, quotaCategory: null };
    const cbState = coordinator
      ? coordinator.getCircuitBreakerState(effectiveModuleName)
      : "closed";
    const available = keyConfigured && !invalidCredential && cooldownMs === 0 && cbState !== "open";
    return {
      provider: "gemini",
      moduleName: effectiveModuleName,
      quotaGroup,
      model,
      available,
      keyConfigured,
      cooldownRemainingSeconds:
        cooldownMs > 0 ? Math.max(1, Math.ceil(cooldownMs / 1000)) : 0,
      cooldownSource: cooldownMetadata.cooldownSource,
      quotaCategory: cooldownMetadata.quotaCategory,
      circuitBreakerState: cbState,
      errorCode: !keyConfigured
        ? "missing_api_key"
        : invalidCredential
          ? "invalid_api_key"
        : cbState === "open"
          ? "circuit_open"
          : cooldownMs > 0
            ? "rate_limited"
            : null,
      message: !keyConfigured
        ? `Gemini API key is not configured for ${effectiveModuleName}.`
        : invalidCredential
          ? "Gemini credential was rejected and is disabled until its configuration changes."
        : cbState === "open"
          ? `Circuit breaker is open for ${effectiveModuleName}.`
          : cooldownMs > 0
            ? `Gemini quota group "${quotaGroup}" is temporarily rate-limited.`
            : "Gemini provider is configured.",
    };
  }

  return {
    provider: "gemini",
    moduleName: effectiveModuleName,
    quotaGroup,
    priority,
    model,
    endpointPath,
    isKeyConfigured,
    generateText,
    getCooldownRemainingMs,
    getCooldownMetadata,
    getMetrics,
    checkHealth,
  };
}

module.exports = {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DAILY_QUOTA_COOLDOWN_MS,
  DEFAULT_TIMEOUT_MS,
  createGeminiClient,
  classifyRateLimit,
  describeHttpErrorCategory,
  getRateLimitCooldownMs,
  getRateLimitCooldownInfo,
  parseRetryAfterMs,
  resetSharedCooldowns,
  sanitizeErrorText,
};
