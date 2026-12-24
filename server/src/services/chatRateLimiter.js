const DEFAULT_MAX_MESSAGES = 5;
const DEFAULT_WINDOW_MS = 10 * 1000;

/**
 * Sliding-window per-user rate limiter.
 *
 * NOTE: Stores counters in process memory. In a multi-instance deployment behind
 * a load balancer, replace this Map with a shared Redis store (e.g., sorted set
 * sliding window or atomic Lua script keyed by `chat_rl:<userId>`).
 */
class ChatRateLimiter {
  constructor({
    maxMessages = DEFAULT_MAX_MESSAGES,
    windowMs = DEFAULT_WINDOW_MS,
    now = () => Date.now(),
  } = {}) {
    this.maxMessages = maxMessages;
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map(); // userId -> number[] (timestamps in ms)
    this.checkCount = 0;
  }

  pruneAll(currentTime) {
    const cutoff = currentTime - this.windowMs;
    for (const [userId, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(userId);
      } else {
        this.buckets.set(userId, active);
      }
    }
  }

  consume(userId) {
    const key = String(userId);
    const currentTime = this.now();
    const cutoff = currentTime - this.windowMs;

    this.checkCount += 1;
    if (this.checkCount % 250 === 0) {
      this.pruneAll(currentTime);
    }

    const existing = this.buckets.get(key) || [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxMessages) {
      const oldestActive = active[0];
      const resetAt = oldestActive + this.windowMs;
      const retryAfterMs = Math.max(0, resetAt - currentTime);
      const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
      this.buckets.set(key, active);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        resetAt,
      };
    }

    active.push(currentTime);
    this.buckets.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxMessages - active.length),
      retryAfterSeconds: 0,
      resetAt: active[0] + this.windowMs,
    };
  }

  reset() {
    this.buckets.clear();
  }
}

function createChatRateLimitMiddleware(options = {}) {
  const limiter =
    options.limiter instanceof ChatRateLimiter
      ? options.limiter
      : new ChatRateLimiter(options);

  const middleware = (req, res, next) => {
    if (!req.user || !req.user.id) {
      return res.status(401).json({
        success: false,
        message: "Authentication is required.",
      });
    }

    const result = limiter.consume(req.user.id);
    if (!result.allowed) {
      res.set("Retry-After", String(result.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: "RATE_LIMIT_EXCEEDED",
        message: `Rate limit exceeded: maximum ${limiter.maxMessages} messages every ${Math.round(limiter.windowMs / 1000)} seconds. Please wait ${result.retryAfterSeconds}s before sending another message.`,
        retryAfterSeconds: result.retryAfterSeconds,
      });
    }

    return next();
  };

  middleware.limiter = limiter;
  return middleware;
}

const defaultChatRateLimiter = createChatRateLimitMiddleware();

module.exports = defaultChatRateLimiter;
module.exports.ChatRateLimiter = ChatRateLimiter;
module.exports.DEFAULT_MAX_MESSAGES = DEFAULT_MAX_MESSAGES;
module.exports.DEFAULT_WINDOW_MS = DEFAULT_WINDOW_MS;
module.exports.createChatRateLimitMiddleware = createChatRateLimitMiddleware;
