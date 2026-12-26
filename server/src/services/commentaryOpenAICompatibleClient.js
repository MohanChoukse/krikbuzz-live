const DEFAULT_TIMEOUT_MS = 12000;

function parseRetryAfterMs(response, now) {
  const header = response?.headers?.get?.("retry-after")
    || response?.headers?.get?.("x-ratelimit-reset-requests");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - now);
  }
  return null;
}

function classifyProviderFailure({ status, bodyText, retryAfterMs }) {
  const evidence = String(bodyText || "").toLowerCase();
  if (status === 401) {
    return { errorCode: "invalid_api_key", retryable: false, disable: true, retryAfterMs: null, quotaCategory: null };
  }
  if (status === 402 || /insufficient_quota|credit|payment required|billing/.test(evidence)) {
    return { errorCode: "payment_required", retryable: false, disable: true, retryAfterMs: null, quotaCategory: "billing" };
  }
  if (status === 403) {
    return { errorCode: "forbidden", retryable: false, disable: true, retryAfterMs: null, quotaCategory: null };
  }
  if (status === 404 || /model.*not found|no such model|unknown model/.test(evidence)) {
    return { errorCode: "model_not_found", retryable: false, disable: true, retryAfterMs: null, quotaCategory: null };
  }
  if (status === 400) {
    return { errorCode: "bad_request", retryable: false, disable: false, retryAfterMs: null, quotaCategory: null };
  }
  if (status === 429) {
    const daily = /daily|per day|per-day|requests per day|tokens per day|quota/.test(evidence);
    return {
      errorCode: daily ? "daily_quota_exhausted" : "rate_limited",
      retryable: !daily,
      disable: false,
      retryAfterMs,
      quotaCategory: daily ? "daily_quota" : "rate",
    };
  }
  if (status >= 500) {
    return { errorCode: "server_error", retryable: true, disable: false, retryAfterMs, quotaCategory: null };
  }
  return { errorCode: "provider_error", retryable: false, disable: false, retryAfterMs: null, quotaCategory: null };
}

function readMessageContent(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("")
      .trim();
  }
  return "";
}

function createOpenAICompatibleCommentaryClient({
  provider,
  endpointUrl,
  getApiKey,
  getModel,
  extraHeaders = () => ({}),
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!provider || !endpointUrl) {
    throw new RangeError("OpenAI-compatible commentary client requires provider and endpointUrl.");
  }

  const metrics = {
    requestsMade: 0,
    successfulRequests: 0,
    failedRequests: 0,
    rateLimit429Count: 0,
    totalLatencyMs: 0,
    lastErrorCategory: null,
    lastSuccessfulRequestAt: null,
  };

  function resolveKey() {
    const key = getApiKey?.();
    return typeof key === "string" ? key.trim() : "";
  }

  function resolveModel() {
    const model = getModel?.();
    if (typeof model !== "string") return "";
    const trimmed = model.trim();
    if (!trimmed || /^YOUR_CONFIGURED_/i.test(trimmed) || /replace.?with|placeholder/i.test(trimmed)) {
      return "";
    }
    return trimmed;
  }

  function isConfigured() {
    return resolveKey().length > 0 && resolveModel().length > 0;
  }

  async function send(body, attempt) {
    const apiKey = resolveKey();
    const started = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    metrics.requestsMade += 1;
    try {
      const response = await fetchImpl(endpointUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...extraHeaders(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const latencyMs = Math.max(0, now() - started);
      metrics.totalLatencyMs += latencyMs;
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const failure = classifyProviderFailure({
          status: response.status,
          bodyText: JSON.stringify(payload?.error || payload || {}),
          retryAfterMs: parseRetryAfterMs(response, now()),
        });
        if (response.status === 429) metrics.rateLimit429Count += 1;
        metrics.failedRequests += 1;
        metrics.lastErrorCategory = failure.errorCode;
        if (attempt === 0 && failure.retryable && response.status >= 500) {
          return send(body, 1);
        }
        logger.error(`[Commentary:${provider}] HTTP ${response.status} (${failure.errorCode})`);
        return { ok: false, provider, statusCode: response.status, latencyMs, ...failure };
      }
      const text = readMessageContent(payload);
      if (!text) {
        metrics.failedRequests += 1;
        metrics.lastErrorCategory = "empty_response";
        return {
          ok: false,
          provider,
          statusCode: response.status,
          errorCode: "empty_response",
          retryable: false,
          disable: false,
          latencyMs,
        };
      }
      metrics.successfulRequests += 1;
      metrics.lastErrorCategory = null;
      metrics.lastSuccessfulRequestAt = new Date(now()).toISOString();
      return { ok: true, provider, text, latencyMs, statusCode: response.status };
    } catch (error) {
      const latencyMs = Math.max(0, now() - started);
      metrics.totalLatencyMs += latencyMs;
      const isTimeout = error?.name === "AbortError" || error?.name === "TimeoutError";
      metrics.failedRequests += 1;
      metrics.lastErrorCategory = isTimeout ? "timeout" : "network_error";
      if (attempt === 0) {
        return send(body, 1);
      }
      logger.error(`[Commentary:${provider}] ${isTimeout ? "timeout" : "network_error"}`);
      return {
        ok: false,
        provider,
        errorCode: isTimeout ? "timeout" : "network_error",
        retryable: true,
        disable: false,
        latencyMs,
        statusCode: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function generateText({
    systemInstruction,
    prompt,
    temperature = 0.3,
    maxOutputTokens = 600,
    jsonMode = true,
  } = {}) {
    if (!resolveKey()) {
      return { ok: false, provider, errorCode: "missing_api_key", retryable: false, disable: false };
    }
    const model = resolveModel();
    if (!model) {
      return { ok: false, provider, errorCode: "missing_model", retryable: false, disable: false };
    }
    const messages = [
      { role: "system", content: systemInstruction || "Return strict JSON only." },
      { role: "user", content: prompt },
    ];
    const body = {
      model,
      temperature,
      max_tokens: maxOutputTokens,
      messages,
    };
    if (!jsonMode) return send(body, 0);
    body.response_format = { type: "json_object" };
    const withJsonMode = await send(body, 0);
    if (withJsonMode.ok || withJsonMode.errorCode !== "bad_request") {
      return withJsonMode;
    }
    return send({ model, temperature, max_tokens: maxOutputTokens, messages }, 0);
  }

  function getMetrics() {
    const completed = metrics.successfulRequests + metrics.failedRequests;
    return {
      provider,
      model: resolveModel() || null,
      configured: isConfigured(),
      requestsMade: metrics.requestsMade,
      successfulRequests: metrics.successfulRequests,
      failedRequests: metrics.failedRequests,
      rateLimit429Count: metrics.rateLimit429Count,
      averageLatencyMs: completed > 0 ? Math.round(metrics.totalLatencyMs / completed) : 0,
      lastErrorCategory: metrics.lastErrorCategory,
      lastSuccessfulRequestAt: metrics.lastSuccessfulRequestAt,
    };
  }

  return { generateText, getMetrics, isConfigured, provider, resolveModel };
}

function createGroqCommentaryClient(options = {}) {
  return createOpenAICompatibleCommentaryClient({
    provider: "groq",
    endpointUrl: "https://api.groq.com/openai/v1/chat/completions",
    getApiKey: () => process.env.GROQ_API_KEY || "",
    getModel: () => process.env.GROQ_MODEL || "",
    ...options,
  });
}

function createOpenRouterCommentaryClient(options = {}) {
  return createOpenAICompatibleCommentaryClient({
    provider: "openrouter",
    endpointUrl: "https://openrouter.ai/api/v1/chat/completions",
    getApiKey: () => process.env.OPENROUTER_API_KEY || "",
    getModel: () => process.env.OPENROUTER_MODEL || "",
    extraHeaders: () => ({
      "HTTP-Referer": process.env.OPENROUTER_SITE_URL || "http://localhost:5173",
      "X-Title": "Krikbuzz Live",
    }),
    ...options,
  });
}

module.exports = {
  classifyProviderFailure,
  createGroqCommentaryClient,
  createOpenAICompatibleCommentaryClient,
  createOpenRouterCommentaryClient,
  parseRetryAfterMs,
};
