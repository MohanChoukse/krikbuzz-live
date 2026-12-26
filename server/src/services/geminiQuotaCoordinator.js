const DEFAULT_SHARED_QUOTA_GROUP = "shared-gemini-project";
const DEFAULT_GROUP_MAX_CONCURRENCY = 2;
const DEFAULT_QUEUE_TIMEOUT_MS = 30000;
const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 5;
const DEFAULT_CIRCUIT_RESET_MS = 30000;
const MIN_COOLDOWN_MS = 1000;
const MAX_COOLDOWN_MS = Number.MAX_SAFE_INTEGER;
const MAX_QUEUE_SIZE = 500;

/**
 * Resolves a module's quota group strictly from verified configuration:
 * 1. Explicit `quotaGroup` override (`*_GEMINI_QUOTA_GROUP`)
 * 2. Verified Google Cloud Project Number (`*_GEMINI_PROJECT_NUMBER`) + model quota boundary
 * 3. Safe fallback `shared-gemini-project` (never assumes distinct keys = distinct projects).
 */
function resolveQuotaGroup({
  explicitQuotaGroup,
  quotaGroupEnvVar,
  projectNumberEnvVar,
  model = "gemini-3.5-flash-lite",
} = {}) {
  if (typeof explicitQuotaGroup === "string" && explicitQuotaGroup.trim().length > 0) {
    return {
      quotaGroup: explicitQuotaGroup.trim(),
      source: "explicit_override",
      projectNumberConfigured: false,
    };
  }

  const envGroup = quotaGroupEnvVar ? process.env[quotaGroupEnvVar] : "";
  if (typeof envGroup === "string" && envGroup.trim().length > 0) {
    return {
      quotaGroup: envGroup.trim(),
      source: "explicit_quota_group",
      projectNumberConfigured: Boolean(
        projectNumberEnvVar &&
          typeof process.env[projectNumberEnvVar] === "string" &&
          process.env[projectNumberEnvVar].trim().length > 0,
      ),
    };
  }

  const rawProjectNum = projectNumberEnvVar ? process.env[projectNumberEnvVar] : "";
  if (typeof rawProjectNum === "string" && rawProjectNum.trim().length > 0) {
    const cleanNum = rawProjectNum.trim();
    const cleanModel = String(model || "gemini-3.5-flash-lite").trim();
    return {
      quotaGroup: `gcp-project-${cleanNum}:${cleanModel}`,
      source: "project_number",
      projectNumberConfigured: true,
    };
  }

  return {
    quotaGroup: DEFAULT_SHARED_QUOTA_GROUP,
    source: "shared_default",
    projectNumberConfigured: false,
  };
}

function clampCooldownMs(ms) {
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)));
}

/**
 * Coordinates rate limits, priority scheduling, bounded concurrency, and
 * circuit-breaker tracking across Gemini modules that share a Google project quota.
 *
 * Separate API keys in the SAME Google project share project-level quotas.
 * Assigning modules the same `quotaGroup` ensures cooldowns and Retry-After
 * backoffs are shared cleanly instead of blindly retrying across keys.
 */
class GeminiQuotaCoordinator {
  constructor({
    now = () => Date.now(),
    defaultMaxConcurrency = DEFAULT_GROUP_MAX_CONCURRENCY,
    queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS,
  } = {}) {
    this.now = now;
    this.defaultMaxConcurrency = defaultMaxConcurrency;
    this.queueTimeoutMs = queueTimeoutMs;
    this.groups = new Map();
    this.modules = new Map();
    this.inFlightByKey = new Map();
    this.credentialCooldowns = new Map();
    this.credentialTails = new Map();
  }

  getCredentialKey(credentialLabel, quotaGroup, model) {
    return `${credentialLabel}:${quotaGroup}:${model}`;
  }

  getCredentialCooldown(credentialLabel, quotaGroup, model) {
    const key = this.getCredentialKey(credentialLabel, quotaGroup, model);
    const entry = this.credentialCooldowns.get(key);
    if (!entry) return { remainingMs: 0, quotaCategory: null, cooldownSource: null };
    const remainingMs = entry.cooldownUntil - this.now();
    if (remainingMs <= 0) {
      this.credentialCooldowns.delete(key);
      return { remainingMs: 0, quotaCategory: null, cooldownSource: null };
    }
    return { ...entry, remainingMs };
  }

  restoreCredentialCooldown(entry) {
    if (!entry?.credentialLabel || !entry?.quotaGroup || !entry?.model) return;
    const cooldownUntil = Number(entry.cooldownUntil);
    if (!Number.isFinite(cooldownUntil) || cooldownUntil <= this.now()) return;
    const key = this.getCredentialKey(entry.credentialLabel, entry.quotaGroup, entry.model);
    this.credentialCooldowns.set(key, { ...entry, cooldownUntil });
    const remainingMs = cooldownUntil - this.now();
    this.setGroupCooldown(entry.quotaGroup, remainingMs, {
      cooldownSource: entry.cooldownSource,
      quotaCategory: entry.quotaCategory,
    });
  }

  async setCredentialCooldown(entry, persist) {
    const cooldownUntil = this.now() + Math.min(
      clampCooldownMs(entry.retryAfterMs),
      Number.MAX_SAFE_INTEGER - this.now(),
    );
    const value = {
      credentialLabel: entry.credentialLabel,
      quotaGroup: entry.quotaGroup,
      model: entry.model,
      quotaCategory: entry.quotaCategory || null,
      cooldownSource: entry.cooldownSource || null,
      cooldownUntil,
    };
    this.restoreCredentialCooldown(value);
    if (typeof persist === "function") {
      await persist(value);
    }
    return value;
  }

  async executeCredentialExclusive(credentialLabel, quotaGroup, model, task) {
    const key = this.getCredentialKey(credentialLabel, quotaGroup, model);
    const previous = this.credentialTails.get(key) || Promise.resolve();
    let release;
    const turn = new Promise((resolve) => { release = resolve; });
    this.credentialTails.set(key, turn);
    await previous.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (this.credentialTails.get(key) === turn) this.credentialTails.delete(key);
    }
  }

  getOrCreateGroup(groupName = DEFAULT_SHARED_QUOTA_GROUP) {
    const key =
      typeof groupName === "string" && groupName.trim().length > 0
        ? groupName.trim()
        : DEFAULT_SHARED_QUOTA_GROUP;
    let group = this.groups.get(key);
    if (!group) {
      group = {
        name: key,
        maxConcurrency: this.defaultMaxConcurrency,
        activeCount: 0,
        queue: [], // sorted by priority desc, enqueuedAt asc
        cooldownUntil: 0,
        cooldownSource: null,
        quotaCategory: null,
        last429At: null,
        total429Count: 0,
        memberModules: new Set(),
      };
      this.groups.set(key, group);
    }
    return group;
  }

  registerModule({
    moduleName,
    quotaGroup = DEFAULT_SHARED_QUOTA_GROUP,
    priority = 50,
    circuitFailureThreshold = DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    circuitResetMs = DEFAULT_CIRCUIT_RESET_MS,
      dailyRequestBudget = null,
  }) {
    const group = this.getOrCreateGroup(quotaGroup);
    group.memberModules.add(moduleName);

    let state = this.modules.get(moduleName);
    if (!state) {
      state = {
        moduleName,
        quotaGroup: group.name,
        priority,
        requestsMade: 0,
        successfulRequests: 0,
        failedRequests: 0,
        rateLimit429Count: 0,
        timeoutCount: 0,
        queueTimeoutCount: 0,
        deduplicatedRequests: 0,
        totalQueueWaitMs: 0,
        queueWaitSamples: 0,
        lastErrorCategory: null,
        lastErrorAt: null,
        lastCooldownSource: null,
        lastQuotaCategory: null,
        totalLatencyMs: 0,
        totalTokensUsed: 0,
        lastSuccessfulRequestAt: null,
        consecutiveFailures: 0,
        circuitBreakerState: "closed", // "closed" | "open" | "half_open"
        circuitOpenedAt: null,
        circuitFailureThreshold,
        circuitResetMs,
        dailyRequestBudget,
        dailyRequestDay: new Date(this.now()).toISOString().slice(0, 10),
        dailyRequestsUsed: 0,
        dailyBudgetDeniedCount: 0,
      };
      this.modules.set(moduleName, state);
    } else {
      state.quotaGroup = group.name;
      state.priority = priority;
      state.circuitFailureThreshold = circuitFailureThreshold;
      state.circuitResetMs = circuitResetMs;
      state.dailyRequestBudget = dailyRequestBudget;
    }
    return state;
  }

  getGroupCooldownRemainingMs(groupName = DEFAULT_SHARED_QUOTA_GROUP) {
    const group = this.groups.get(groupName);
    if (!group) return 0;
    const remaining = group.cooldownUntil - this.now();
    return remaining > 0 ? remaining : 0;
  }

  getGroupCooldownMetadata(groupName = DEFAULT_SHARED_QUOTA_GROUP) {
    const group = this.groups.get(groupName);
    if (!group || this.getGroupCooldownRemainingMs(groupName) === 0) {
      return { cooldownSource: null, quotaCategory: null };
    }
    return {
      cooldownSource: group.cooldownSource,
      quotaCategory: group.quotaCategory,
    };
  }

  setGroupCooldown(
    groupName = DEFAULT_SHARED_QUOTA_GROUP,
    delayMs,
    { cooldownSource = null, quotaCategory = null } = {},
  ) {
    const group = this.getOrCreateGroup(groupName);
    const until =
      this.now() +
      Math.min(clampCooldownMs(delayMs), Number.MAX_SAFE_INTEGER - this.now());
    if (until > group.cooldownUntil) {
      group.cooldownUntil = until;
      group.cooldownSource = cooldownSource;
      group.quotaCategory = quotaCategory;
    }
    group.last429At = new Date(this.now()).toISOString();
    group.total429Count += 1;
  }

  clearGroupCooldown(groupName = DEFAULT_SHARED_QUOTA_GROUP) {
    const group = this.groups.get(groupName);
    if (group) {
      group.cooldownUntil = 0;
      group.cooldownSource = null;
      group.quotaCategory = null;
    }
  }

  getCircuitBreakerState(moduleName) {
    const state = this.modules.get(moduleName);
    if (!state) return "closed";
    if (state.circuitBreakerState === "open") {
      if (this.now() - (state.circuitOpenedAt || 0) >= state.circuitResetMs) {
        state.circuitBreakerState = "half_open";
      }
    }
    return state.circuitBreakerState;
  }

  recordAttemptStart(moduleName) {
    const state = this.modules.get(moduleName) || this.registerModule({ moduleName });
    state.requestsMade += 1;
  }

  tryConsumeDailyRequest(moduleName) {
    const state = this.modules.get(moduleName);
    if (!state || !Number.isFinite(state.dailyRequestBudget)) return true;
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (state.dailyRequestDay !== today) {
      state.dailyRequestDay = today;
      state.dailyRequestsUsed = 0;
    }
    if (state.dailyRequestsUsed >= state.dailyRequestBudget) {
      state.dailyBudgetDeniedCount += 1;
      state.lastErrorCategory = "daily_budget_exhausted";
      state.lastErrorAt = new Date(this.now()).toISOString();
      return false;
    }
    state.dailyRequestsUsed += 1;
    return true;
  }

  recordOutcome(moduleName, { ok, latencyMs = 0, tokensUsed = 0, is429 = false, retryAfterMs = null, errorCode = null, errorCategory = null, cooldownSource = null }) {
    const state = this.modules.get(moduleName) || this.registerModule({ moduleName });
    state.totalLatencyMs += Math.max(0, Number(latencyMs) || 0);

    if (ok) {
      state.successfulRequests += 1;
      state.totalTokensUsed += Math.max(0, Number(tokensUsed) || 0);
      state.lastSuccessfulRequestAt = new Date(this.now()).toISOString();
      state.consecutiveFailures = 0;
      state.circuitBreakerState = "closed";
      state.circuitOpenedAt = null;
      state.lastErrorCategory = null;
      return;
    }

    state.failedRequests += 1;
    state.lastErrorCategory = errorCategory || errorCode || "provider_error";
    state.lastErrorAt = new Date(this.now()).toISOString();
    state.lastCooldownSource = cooldownSource;
    state.lastQuotaCategory = is429 ? errorCategory : null;
    if (errorCode === "timeout") state.timeoutCount += 1;
    state.consecutiveFailures += 1;

    if (is429) {
      state.rateLimit429Count += 1;
      if (retryAfterMs) {
        this.setGroupCooldown(state.quotaGroup, retryAfterMs, {
          cooldownSource,
          quotaCategory: errorCategory,
        });
      }
    }

    if (
      state.circuitBreakerState === "half_open" ||
      state.consecutiveFailures >= state.circuitFailureThreshold
    ) {
      state.circuitBreakerState = "open";
      state.circuitOpenedAt = this.now();
    }
  }

  getModuleQueueSize(moduleName) {
    let count = 0;
    for (const group of this.groups.values()) {
      for (const item of group.queue) {
        if (item.moduleName === moduleName) {
          count += 1;
        }
      }
    }
    return count;
  }

  getModuleMetrics(moduleName) {
    const state = this.modules.get(moduleName);
    if (!state) {
      return {
        moduleName,
        quotaGroup: DEFAULT_SHARED_QUOTA_GROUP,
        requestsMade: 0,
        successfulRequests: 0,
        failedRequests: 0,
        rateLimit429Count: 0,
        dailyRequestBudget: null,
        dailyRequestsUsed: 0,
        dailyRequestsRemaining: null,
        dailyBudgetDeniedCount: 0,
        timeoutCount: 0,
        queueTimeoutCount: 0,
        deduplicatedRequests: 0,
        averageQueueWaitMs: 0,
        lastErrorCategory: null,
        lastErrorAt: null,
        lastCooldownSource: null,
        lastQuotaCategory: null,
        averageLatencyMs: 0,
        totalTokensUsed: 0,
        queueSize: 0,
        lastSuccessfulRequestAt: null,
        circuitBreakerState: "closed",
      };
    }

    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (state.dailyRequestDay !== today) {
      state.dailyRequestDay = today;
      state.dailyRequestsUsed = 0;
    }

    const totalCompleted = state.successfulRequests + state.failedRequests;
    return {
      moduleName: state.moduleName,
      quotaGroup: state.quotaGroup,
      requestsMade: state.requestsMade,
      successfulRequests: state.successfulRequests,
      failedRequests: state.failedRequests,
      rateLimit429Count: state.rateLimit429Count,
      dailyRequestBudget: Number.isFinite(state.dailyRequestBudget) ? state.dailyRequestBudget : null,
      dailyRequestsUsed: state.dailyRequestsUsed,
      dailyRequestsRemaining: Number.isFinite(state.dailyRequestBudget)
        ? Math.max(0, state.dailyRequestBudget - state.dailyRequestsUsed)
        : null,
      dailyBudgetDeniedCount: state.dailyBudgetDeniedCount,
      timeoutCount: state.timeoutCount,
      queueTimeoutCount: state.queueTimeoutCount,
      deduplicatedRequests: state.deduplicatedRequests,
      averageQueueWaitMs: state.queueWaitSamples > 0
        ? Math.round(state.totalQueueWaitMs / state.queueWaitSamples)
        : 0,
      lastErrorCategory: state.lastErrorCategory,
      lastErrorAt: state.lastErrorAt,
      lastCooldownSource: state.lastCooldownSource,
      lastQuotaCategory: state.lastQuotaCategory,
      averageLatencyMs:
        totalCompleted > 0 ? Math.round(state.totalLatencyMs / totalCompleted) : 0,
      totalTokensUsed: state.totalTokensUsed,
      queueSize: this.getModuleQueueSize(moduleName),
      lastSuccessfulRequestAt: state.lastSuccessfulRequestAt,
      circuitBreakerState: this.getCircuitBreakerState(moduleName),
    };
  }

  getQuotaGroupSummaries() {
    const result = [];
    for (const group of this.groups.values()) {
      const remainingMs = this.getGroupCooldownRemainingMs(group.name);
      result.push({
        quotaGroup: group.name,
        memberModules: Array.from(group.memberModules),
        activeRequests: group.activeCount,
        queuedRequests: group.queue.length,
        maxConcurrency: group.maxConcurrency,
        cooldownRemainingSeconds:
          remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0,
        total429Count: group.total429Count,
        last429At: group.last429At,
        cooldownSource: remainingMs > 0 ? group.cooldownSource : null,
        quotaCategory: remainingMs > 0 ? group.quotaCategory : null,
      });
    }
    return result;
  }

  /**
   * Executes a task through the quota group's priority queue with optional
   * in-flight request deduplication. Higher priority numbers run first so
   * moderation & Ask Match are never starved by background commentary.
   */
  execute({
    moduleName,
    quotaGroup = DEFAULT_SHARED_QUOTA_GROUP,
    priority = 50,
    dedupeKey = null,
    task,
  }) {
    if (dedupeKey) {
      const fullKey = `${moduleName}:${dedupeKey}`;
      const existing = this.inFlightByKey.get(fullKey);
      if (existing) {
        const state = this.modules.get(moduleName);
        if (state) state.deduplicatedRequests += 1;
        return existing;
      }
      const wrapped = this.enqueue({ moduleName, quotaGroup, priority, task }).finally(() => {
        this.inFlightByKey.delete(fullKey);
      });
      this.inFlightByKey.set(fullKey, wrapped);
      return wrapped;
    }

    return this.enqueue({ moduleName, quotaGroup, priority, task });
  }

  enqueue({ moduleName, quotaGroup, priority, task }) {
    if (!this.modules.has(moduleName)) {
      this.registerModule({ moduleName, quotaGroup, priority });
    }
    const group = this.getOrCreateGroup(quotaGroup);
    return new Promise((resolve, reject) => {
      if (group.queue.length >= MAX_QUEUE_SIZE) {
        resolve({ ok: false, provider: "gemini", moduleName, statusCode: 503, errorCode: "queue_full", retryable: true, message: "AI service is busy right now. Please try again shortly." });
        return;
      }
      const entry = {
        moduleName,
        priority,
        enqueuedAt: this.now(),
        task,
        resolve,
        reject,
        timeout: null,
      };
      entry.timeout = setTimeout(() => {
        const index = group.queue.indexOf(entry);
        if (index < 0) return;
        group.queue.splice(index, 1);
        const state = this.modules.get(moduleName);
        if (state) state.queueTimeoutCount += 1;
        resolve({ ok: false, provider: "gemini", moduleName, statusCode: 503, errorCode: "queue_timeout", retryable: true, message: "AI service is busy right now. Please try again shortly." });
        this.drainGroup(group);
      }, this.queueTimeoutMs);
      group.queue.push(entry);
      // Highest priority first; FIFO within the same priority.
      group.queue.sort((a, b) => {
        const aPriority = a.priority + Math.floor((this.now() - a.enqueuedAt) / 1000) * 10;
        const bPriority = b.priority + Math.floor((this.now() - b.enqueuedAt) / 1000) * 10;
        if (bPriority !== aPriority) return bPriority - aPriority;
        return a.enqueuedAt - b.enqueuedAt;
      });
      this.drainGroup(group);
    });
  }

  drainGroup(group) {
    while (group.activeCount < group.maxConcurrency && group.queue.length > 0) {
      group.queue.sort((a, b) => {
        const aPriority = a.priority + Math.floor((this.now() - a.enqueuedAt) / 1000) * 10;
        const bPriority = b.priority + Math.floor((this.now() - b.enqueuedAt) / 1000) * 10;
        return bPriority - aPriority || a.enqueuedAt - b.enqueuedAt;
      });
      const entry = group.queue.shift();
      clearTimeout(entry.timeout);
      const state = this.modules.get(entry.moduleName);
      if (state) {
        state.totalQueueWaitMs += Math.max(0, this.now() - entry.enqueuedAt);
        state.queueWaitSamples += 1;
      }
      group.activeCount += 1;
      Promise.resolve()
        .then(() => entry.task())
        .then(entry.resolve, entry.reject)
        .finally(() => {
          group.activeCount -= 1;
          this.drainGroup(group);
        });
    }
  }

  reset() {
    for (const group of this.groups.values()) {
      for (const entry of group.queue) {
        clearTimeout(entry.timeout);
        entry.resolve({ ok: false, provider: "gemini", moduleName: entry.moduleName, statusCode: 503, errorCode: "queue_reset", retryable: true, message: "AI service request was cancelled." });
      }
    }
    this.groups.clear();
    this.modules.clear();
    this.inFlightByKey.clear();
    this.credentialCooldowns.clear();
    this.credentialTails.clear();
  }
}

const sharedGeminiQuotaCoordinator = new GeminiQuotaCoordinator();

module.exports = {
  DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
  DEFAULT_CIRCUIT_RESET_MS,
  DEFAULT_GROUP_MAX_CONCURRENCY,
  DEFAULT_QUEUE_TIMEOUT_MS,
  DEFAULT_SHARED_QUOTA_GROUP,
  GeminiQuotaCoordinator,
  resolveQuotaGroup,
  sharedGeminiQuotaCoordinator,
};
