const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 8000;
const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_API_VERSION = "v1beta";

function extractJsonObject(text) {
  if (typeof text !== "string") {
    return null;
  }
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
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

function getSafeUserUnavailableMessage(status) {
  if (status === 429) {
    return "Chat moderation is busy right now. Please try again shortly.";
  }
  return "Chat moderation is temporarily unavailable. Please try again shortly.";
}

function buildModerationPrompt(message) {
  return [
    "You are a strict, fair chat moderator for a live cricket fan match centre.",
    "Evaluate the user message inside <message> tags for abusive, hateful, threatening, harassing, sexually explicit, or otherwise inappropriate content.",
    "Normal sports banter, cheering, cricket predictions, criticism of match tactics, and mild disappointment (e.g. 'terrible bowling', 'what a drop') MUST be allowed.",
    "Return ONLY valid JSON with no extra text:",
    '{"allowed": boolean, "category": "safe"|"abuse"|"hate"|"threat"|"harassment"|"inappropriate", "reason": "short user-friendly reason"}',
    `<message>${message}</message>`,
  ].join("\n");
}

function createModerationService({
  getApiKey = () => process.env.GEMINI_API_KEY,
  model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  logger = console,
} = {}) {
  const endpointPath = `/${GEMINI_API_VERSION}/models/${encodeURIComponent(model)}:generateContent`;
  const endpointUrl = `${GEMINI_API_ORIGIN}${endpointPath}`;

  async function moderateMessage(rawMessage) {
    const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
    if (!message) {
      return {
        allowed: false,
        statusCode: 400,
        category: "invalid",
        reason: "Message cannot be empty.",
        source: "validation",
      };
    }

    const apiKey = getApiKey();
    if (!apiKey || typeof apiKey !== "string" || apiKey.trim().length === 0) {
      logger.error("[Moderation] GEMINI_API_KEY is not configured.", {
        model,
        endpointPath,
      });
      return {
        allowed: false,
        statusCode: 503,
        category: "unavailable",
        reason: getSafeUserUnavailableMessage(503),
        source: "config",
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
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: buildModerationPrompt(message) }],
            },
          ],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 200,
            responseMimeType: "application/json",
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let errorPayload = null;
        try {
          errorPayload = await response.json();
        } catch {
          errorPayload = null;
        }
        const safeMessage = sanitizeErrorText(
          errorPayload?.error?.message || "No error message returned by provider.",
          apiKey,
        );
        const providerStatus =
          typeof errorPayload?.error?.status === "string"
            ? errorPayload.error.status
            : null;
        const category = describeHttpErrorCategory(response.status);

        logger.error(`[Moderation] Gemini HTTP error: ${response.status}`, {
          status: response.status,
          providerStatus,
          category,
          message: safeMessage,
          model,
          endpointPath,
        });

        // Always fail closed with 503 when Gemini cannot evaluate the message.
        return {
          allowed: false,
          statusCode: 503,
          category,
          reason: getSafeUserUnavailableMessage(response.status),
          source: "ai_error",
        };
      }

      const data = await response.json();
      const rawText =
        data?.candidates?.[0]?.content?.parts
          ?.map((part) => (typeof part.text === "string" ? part.text : ""))
          .join("") || "";

      const decision = extractJsonObject(rawText);
      if (!decision || typeof decision.allowed !== "boolean") {
        logger.error("[Moderation] Invalid JSON response from AI provider.", {
          model,
          endpointPath,
        });
        return {
          allowed: false,
          statusCode: 503,
          category: "unavailable",
          reason: getSafeUserUnavailableMessage(503),
          source: "ai_parse_error",
        };
      }

      if (!decision.allowed) {
        const reason =
          typeof decision.reason === "string" && decision.reason.trim().length > 0
            ? decision.reason.trim().slice(0, 180)
            : "Your message violates community guidelines and was blocked.";
        return {
          allowed: false,
          statusCode: 422,
          category:
            typeof decision.category === "string"
              ? decision.category
              : "inappropriate",
          reason,
          source: "ai",
        };
      }

      return {
        allowed: true,
        statusCode: 200,
        category: "safe",
        reason: null,
        source: "ai",
      };
    } catch (error) {
      const isTimeout = error?.name === "AbortError";
      logger.error(
        `[Moderation] Request failed safely: ${isTimeout ? "TimeoutError" : error?.name || "Error"}`,
        {
          model,
          endpointPath,
          timeout: isTimeout,
          message: sanitizeErrorText(error?.message || "Request failed", apiKey),
        },
      );
      return {
        allowed: false,
        statusCode: 503,
        category: isTimeout ? "timeout" : "unavailable",
        reason: getSafeUserUnavailableMessage(503),
        source: "ai_error",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { moderateMessage, model, endpointPath };
}

const defaultModerationService = createModerationService();

module.exports = defaultModerationService;
module.exports.DEFAULT_GEMINI_MODEL = DEFAULT_GEMINI_MODEL;
module.exports.createModerationService = createModerationService;
module.exports.describeHttpErrorCategory = describeHttpErrorCategory;
module.exports.extractJsonObject = extractJsonObject;
module.exports.sanitizeErrorText = sanitizeErrorText;
