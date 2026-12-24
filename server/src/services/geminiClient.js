const {
  DEFAULT_GEMINI_MODEL,
  describeHttpErrorCategory,
  sanitizeErrorText,
} = require("./moderationService");

const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_API_VERSION = "v1beta";
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 15000;
const MAX_RETRY_AFTER_MS = 120000;
const MIN_RETRY_AFTER_MS = 1000;

// Shared per-model cooldown prevents retry storms across Commentary & Ask Match
// when the shared GEMINI_API_KEY hits its RPM quota.
const sharedCooldownUntilByModel = new Map();

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

function clampRetryMs(ms) {
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(ms)));
}

/**
 * Parses retry delay from HTTP `Retry-After` header (seconds or HTTP-date),
 * Google's `error.details[].retryDelay` ("44s" / "44.8s"), or message text.
 */
function parseRetryAfterMs(response, errorPayload, nowMs = Date.now()) {
  const headerVal =
    response?.headers && typeof response.headers.get === "function"
      ? response.headers.get("retry-after")
      : null;

  if (headerVal && typeof headerVal === "string") {
    const trimmed = headerVal.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return clampRetryMs(Number(trimmed) * 1000);
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      const diff = parsedDate - nowMs;
      if (diff > 0) {
        return clampRetryMs(diff);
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
        return clampRetryMs(Number(match[1]) * 1000);
      }
    }
  }

  const message =
    typeof errorPayload?.error?.message === "string"
      ? errorPayload.error.message
      : "";
  const msgMatch = message.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (msgMatch) {
    return clampRetryMs(Number(msgMatch[1]) * 1000);
  }

  return null;
}

function resetSharedCooldowns() {
  sharedCooldownUntilByModel.clear();
}

/**
 * Reusable Gemini Developer API client sharing the project's existing
 * GEMINI_API_KEY / GEMINI_MODEL conventions, Retry-After parsing,
 * shared 429 cooldown protection, and safe error sanitization.
 */
function createGeminiClient({
  getApiKey = () => process.env.GEMINI_API_KEY,
  model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  defaultRateLimitCooldownMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  cooldownStore = sharedCooldownUntilByModel,
  now = () => Date.now(),
  logger = console,
  tag = "Gemini",
} = {}) {
  const endpointPath = `/${GEMINI_API_VERSION}/models/${encodeURIComponent(model)}:generateContent`;
  const endpointUrl = `${GEMINI_API_ORIGIN}${endpointPath}`;

  function getCooldownRemainingMs() {
    const until = cooldownStore.get(model) || 0;
    const remaining = until - now();
    return remaining > 0 ? remaining : 0;
  }

  function setCooldown(delayMs) {
    const until = now() + clampRetryMs(delayMs);
    const current = cooldownStore.get(model) || 0;
    if (until > current) {
      cooldownStore.set(model, until);
    }
  }

  async function generateText({
    prompt,
    systemInstruction,
    temperature = 0.2,
    maxOutputTokens = 160,
    responseMimeType,
  }) {
    const apiKey = getApiKey();
    if (!apiKey || typeof apiKey !== "string" || apiKey.trim().length === 0) {
      logger.error(`[${tag}] GEMINI_API_KEY is not configured.`, {
        model,
        endpointPath,
      });
      return {
        ok: false,
        statusCode: 503,
        errorCode: "missing_api_key",
        retryable: false,
        retryAfterMs: null,
        retryAfterSeconds: null,
        message: "AI service is temporarily unavailable.",
      };
    }

    // Short-circuit locally while in shared 429 cooldown to prevent retry storms.
    const remainingCooldownMs = getCooldownRemainingMs();
    if (remainingCooldownMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(remainingCooldownMs / 1000));
      return {
        ok: false,
        statusCode: 429,
        errorCode: "rate_limited",
        retryable: true,
        retryAfterMs: remainingCooldownMs,
        retryAfterSeconds,
        cooldownActive: true,
        message: `AI service is temporarily rate-limited. Please try again in ${retryAfterSeconds}s.`,
      };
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

      if (!response.ok) {
        let errorPayload = null;
        try {
          errorPayload = await response.json();
        } catch {
          errorPayload = null;
        }
        const errorCode = describeHttpErrorCategory(response.status);
        const safeMessage = sanitizeErrorText(
          errorPayload?.error?.message || "Provider request failed.",
          apiKey,
        );
        const retryAfterMs =
          response.status === 429
            ? parseRetryAfterMs(response, errorPayload, now()) ||
              defaultRateLimitCooldownMs
            : null;
        const retryAfterSeconds = retryAfterMs
          ? Math.max(1, Math.ceil(retryAfterMs / 1000))
          : null;

        if (response.status === 429 && retryAfterMs) {
          setCooldown(retryAfterMs);
        }

        logger.error(`[${tag}] Gemini HTTP error: ${response.status}`, {
          status: response.status,
          errorCode,
          model,
          endpointPath,
          ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
          message: safeMessage,
        });

        return {
          ok: false,
          statusCode: response.status === 429 ? 429 : 503,
          errorCode,
          retryable: isRetryableStatus(response.status),
          retryAfterMs,
          retryAfterSeconds,
          message:
            response.status === 429
              ? `AI service is busy right now. Please try again in ${retryAfterSeconds}s.`
              : "AI service is temporarily unavailable. Please try again shortly.",
        };
      }

      // Clear any stale cooldown on success.
      cooldownStore.delete(model);

      const data = await response.json();
      const rawText =
        data?.candidates?.[0]?.content?.parts
          ?.map((part) => (typeof part.text === "string" ? part.text : ""))
          .join("") || "";
      const text = rawText.trim();

      if (!text) {
        logger.error(`[${tag}] Gemini returned empty text.`, {
          model,
          endpointPath,
        });
        return {
          ok: false,
          statusCode: 503,
          errorCode: "empty_response",
          retryable: true,
          retryAfterMs: null,
          retryAfterSeconds: null,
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

      return {
        ok: true,
        text: cleanText,
        model,
      };
    } catch (error) {
      const isTimeout = error?.name === "AbortError";
      logger.error(
        `[${tag}] Request failed safely: ${isTimeout ? "TimeoutError" : error?.name || "Error"}`,
        {
          model,
          endpointPath,
          timeout: isTimeout,
          message: sanitizeErrorText(error?.message || "Request failed", apiKey),
        },
      );
      return {
        ok: false,
        statusCode: 503,
        errorCode: isTimeout ? "timeout" : "network_error",
        retryable: true,
        retryAfterMs: null,
        retryAfterSeconds: null,
        message: "AI service is temporarily unavailable. Please try again shortly.",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    generateText,
    getCooldownRemainingMs,
    model,
    endpointPath,
  };
}

module.exports = {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_TIMEOUT_MS,
  createGeminiClient,
  parseRetryAfterMs,
  resetSharedCooldowns,
};
