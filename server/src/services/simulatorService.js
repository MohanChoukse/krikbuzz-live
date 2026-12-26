const { generateAndPersistNextBall } = require("./matchService");

const DEFAULT_INTERVAL_MS = 3000;
const ERROR_RETRY_MS = 3000;
const DEFAULT_WICKET_TYPES = ["bowled", "caught", "lbw", "stumped", "run-out"];

/**
 * Generates realistic cricket delivery outcomes.
 * Accepts an injectable `random` function (returning [0, 1)) for deterministic tests.
 */
function createOutcomeGenerator({ random = Math.random } = {}) {
  return function generateOutcome() {
    const roll = random();

    if (roll < 0.28) {
      return { runs: 0, extras: 0, extraType: "none", wicket: false };
    }
    if (roll < 0.58) {
      return { runs: 1, extras: 0, extraType: "none", wicket: false };
    }
    if (roll < 0.68) {
      return { runs: 2, extras: 0, extraType: "none", wicket: false };
    }
    if (roll < 0.7) {
      return { runs: 3, extras: 0, extraType: "none", wicket: false };
    }
    if (roll < 0.82) {
      return { runs: 4, extras: 0, extraType: "none", wicket: false };
    }
    if (roll < 0.88) {
      return { runs: 6, extras: 0, extraType: "none", wicket: false };
    }
    if (roll < 0.92) {
      return { runs: 0, extras: 1, extraType: "wide", wicket: false };
    }
    if (roll < 0.95) {
      const bonusBatRun = random() < 0.35 ? 1 : 0;
      return {
        runs: bonusBatRun,
        extras: 1,
        extraType: "no-ball",
        wicket: false,
      };
    }

    const wicketTypeIndex = Math.min(
      DEFAULT_WICKET_TYPES.length - 1,
      Math.floor(random() * DEFAULT_WICKET_TYPES.length),
    );
    return {
      runs: 0,
      extras: 0,
      extraType: "none",
      wicket: true,
      wicketType: DEFAULT_WICKET_TYPES[wicketTypeIndex],
    };
  };
}

class MatchSimulatorService {
  constructor() {
    this.loops = new Map();
    this.onBallPersisted = null;
  }

  /**
   * Registers a callback invoked ONLY after a ball and its match update
   * have been successfully persisted to MongoDB.
   * Listener errors are isolated so they never interrupt simulation.
   */
  setOnBallPersisted(handler) {
    this.onBallPersisted = typeof handler === "function" ? handler : null;
  }

  async notifyBallPersisted(result, entry) {
    if (!this.onBallPersisted) {
      return;
    }
    try {
      await this.onBallPersisted(result);
    } catch (error) {
      const logger = entry?.logger || console;
      logger.error(
        `[Simulator:${result?.ball?.matchId || "unknown"}] Post-persist listener error: ${error?.name || "Error"}`,
      );
    }
  }

  getOrCreateEntry(matchId) {
    let entry = this.loops.get(matchId);
    if (!entry) {
      entry = {
        running: false,
        inFlight: null,
        timer: null,
        intervalMs: DEFAULT_INTERVAL_MS,
        outcomeGenerator: createOutcomeGenerator(),
        consecutiveErrors: 0,
        lastError: null,
        lastBallSeq: null,
        lastTickAt: null,
        logger: console,
      };
      this.loops.set(matchId, entry);
    }
    return entry;
  }

  scheduleNextTick(matchId, entry, delayMs) {
    if (!entry.running) {
      return;
    }

    if (entry.timer) {
      clearTimeout(entry.timer);
    }

    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.runSingleTick(matchId, entry);
    }, delayMs);

    if (typeof entry.timer.unref === "function") {
      entry.timer.unref();
    }
  }

  async executeSerializedStep(matchId, entry, outcomeGenerator) {
    if (entry.inFlight) {
      return entry.inFlight;
    }

    const task = (async () => {
      const result = await generateAndPersistNextBall(
        matchId,
        outcomeGenerator || entry.outcomeGenerator,
      );
      entry.consecutiveErrors = 0;
      entry.lastError = null;
      entry.lastBallSeq = result.ball.seq;
      entry.lastTickAt = new Date().toISOString();
      if (result.match?.status === "completed") {
        entry.running = false;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
      }
      // Only broadcast after Ball.create and Match update have both succeeded.
      await this.notifyBallPersisted(result, entry);
      return result;
    })();

    entry.inFlight = task;
    try {
      return await task;
    } finally {
      if (entry.inFlight === task) {
        entry.inFlight = null;
      }
    }
  }

  async runSingleTick(matchId, entry) {
    if (!entry.running) {
      return;
    }

    try {
      const result = await this.executeSerializedStep(matchId, entry);
      if (result?.match?.status === "completed") {
        // Match finished cleanly — stop the simulator loop permanently for this match.
        this.stop(matchId);
        return;
      }
      this.scheduleNextTick(matchId, entry, entry.intervalMs);
    } catch (error) {
      if (error?.code === "MATCH_COMPLETED") {
        this.stop(matchId);
        return;
      }
      entry.consecutiveErrors += 1;
      entry.lastError = error?.name || "SimulationError";
      const safeMessage =
        error?.name === "MongoServerError" && error?.code === 11000
          ? "Duplicate sequence conflict detected; skipping retry."
          : error?.name || "Error";
      entry.logger.error(
        `[Simulator:${matchId}] Tick failed (attempt ${entry.consecutiveErrors}): ${safeMessage}`,
      );
      // Do not silently kill the simulator; retry safely after backoff.
      this.scheduleNextTick(matchId, entry, ERROR_RETRY_MS);
    }
  }

  /**
   * Starts the simulator loop for a match. Idempotent: calling start()
   * on an already running match will not spawn a duplicate loop.
   */
  start(
    matchId,
    {
      intervalMs = DEFAULT_INTERVAL_MS,
      outcomeGenerator,
      logger = console,
      runImmediately = false,
    } = {},
  ) {
    if (typeof matchId !== "string" || matchId.trim().length === 0) {
      throw new Error("A valid matchId is required to start the simulator.");
    }

    const entry = this.getOrCreateEntry(matchId);

    if (entry.running) {
      return this.getStatus(matchId);
    }

    entry.intervalMs = Math.max(50, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    if (typeof outcomeGenerator === "function") {
      entry.outcomeGenerator = outcomeGenerator;
    }
    entry.logger = logger;
    entry.running = true;

    if (runImmediately) {
      this.scheduleNextTick(matchId, entry, 0);
    } else {
      this.scheduleNextTick(matchId, entry, entry.intervalMs);
    }

    return this.getStatus(matchId);
  }

  isRunning(matchId) {
    const entry = this.loops.get(matchId);
    return Boolean(entry && entry.running);
  }

  getActiveMatchIds() {
    const active = [];
    for (const [matchId, entry] of this.loops.entries()) {
      if (entry.running) {
        active.push(matchId);
      }
    }
    return active;
  }

  stop(matchId) {
    const entry = this.loops.get(matchId);
    if (!entry) {
      return {
        matchId,
        running: false,
        intervalMs: DEFAULT_INTERVAL_MS,
        consecutiveErrors: 0,
        lastError: null,
        lastBallSeq: null,
        lastTickAt: null,
      };
    }

    entry.running = false;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    return this.getStatus(matchId);
  }

  stopAll() {
    for (const matchId of this.loops.keys()) {
      this.stop(matchId);
    }
  }

  /**
   * Generates and persists a single ball synchronously with respect to the
   * match's in-flight lock so it never races with the running loop.
   */
  async step(matchId, { outcomeGenerator } = {}) {
    const entry = this.getOrCreateEntry(matchId);
    if (entry.inFlight) {
      await entry.inFlight.catch(() => {});
    }
    return this.executeSerializedStep(matchId, entry, outcomeGenerator);
  }

  getStatus(matchId) {
    const entry = this.loops.get(matchId);
    if (!entry) {
      return {
        matchId,
        running: false,
        intervalMs: DEFAULT_INTERVAL_MS,
        consecutiveErrors: 0,
        lastError: null,
        lastBallSeq: null,
        lastTickAt: null,
      };
    }

    return {
      matchId,
      running: entry.running,
      inFlight: Boolean(entry.inFlight),
      intervalMs: entry.intervalMs,
      consecutiveErrors: entry.consecutiveErrors,
      lastError: entry.lastError,
      lastBallSeq: entry.lastBallSeq,
      lastTickAt: entry.lastTickAt,
    };
  }
}

const simulatorService = new MatchSimulatorService();

module.exports = simulatorService;
module.exports.DEFAULT_INTERVAL_MS = DEFAULT_INTERVAL_MS;
module.exports.MatchSimulatorService = MatchSimulatorService;
module.exports.createOutcomeGenerator = createOutcomeGenerator;
