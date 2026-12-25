const Ball = require("../models/Ball");
const Match = require("../models/Match");
const { syncSequenceFloor } = require("../models/SequenceCounter");
const {
  MAX_INNINGS,
  createFreshMatch,
  getMatchWithScore,
} = require("./matchService");
const { scorePendingCompletedOvers } = require("./predictionService");
const defaultSimulatorService = require("./simulatorService");

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function createLifecycleError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function isMatchEligibleForSimulation(match) {
  if (!match || match.status !== "live") {
    return false;
  }
  if (match.continuousCycles === true) {
    return true;
  }
  const maxInnings = match.maxInnings ?? MAX_INNINGS;
  return match.currentInnings >= 1 && match.currentInnings <= maxInnings;
}

function createMatchLifecycleService({
  simulatorService = defaultSimulatorService,
  matchModel = Match,
  ballModel = Ball,
  createMatchFn = createFreshMatch,
  syncFloorFn = syncSequenceFloor,
  scorePendingFn = scorePendingCompletedOvers,
  getMatchFn = getMatchWithScore,
} = {}) {
  let recoveryPromise = null;

  /**
   * Safely validates eligibility, syncs sequence counter floor, and starts the
   * simulator idempotently. Never restarts completed or invalid matches.
   */
  async function startMatchSimulator(
    matchId,
    { intervalMs, outcomeGenerator, logger = console, runImmediately = false } = {},
  ) {
    if (typeof matchId !== "string" || !MATCH_ID_PATTERN.test(matchId)) {
      throw createLifecycleError(400, "INVALID_MATCH_ID", "Invalid match ID.");
    }

    const match = await matchModel.findOne({ matchId }).lean();
    if (!match) {
      throw createLifecycleError(404, "MATCH_NOT_FOUND", "Match not found.");
    }

    const maxInnings = match.maxInnings ?? MAX_INNINGS;
    const isCompletedFiniteMatch =
      !match.continuousCycles &&
      (match.status === "completed" || match.currentInnings > maxInnings);
    if (isCompletedFiniteMatch || (match.continuousCycles && match.status === "completed")) {
      throw createLifecycleError(
        409,
        "MATCH_COMPLETED",
        match.result || "Match is already completed and cannot be restarted.",
      );
    }

    if (match.status !== "live") {
      throw createLifecycleError(
        409,
        "MATCH_NOT_LIVE",
        `Match "${matchId}" is not in a live state (status: ${match.status}).`,
      );
    }

    const wasRunning = simulatorService.isRunning(matchId);
    if (!wasRunning) {
      const latestBall = await ballModel
        .findOne({ matchId })
        .sort({ seq: -1 })
        .select("seq")
        .lean();
      const floorSeq = Math.max(latestBall ? latestBall.seq : 0, match.lastSeq || 0);
      await syncFloorFn(matchId, floorSeq);
    }

    const simulator = simulatorService.start(matchId, {
      intervalMs,
      outcomeGenerator,
      logger,
      runImmediately,
    });

    const matchDTO = (await getMatchFn(matchId)) || match;
    return {
      match: matchDTO,
      simulator,
      startedNow: !wasRunning && Boolean(simulator?.running),
    };
  }

  /**
   * Creates a fresh match in MongoDB and automatically starts its simulator.
   * Never starts a simulator if persistence fails.
   */
  async function createAndStartMatch({
    matchId,
    title,
    venue,
    format,
    maxOvers,
    startSimulator = true,
    intervalMs,
    outcomeGenerator,
    logger = console,
  } = {}) {
    if (typeof startSimulator !== "boolean") {
      throw createLifecycleError(
        400,
        "INVALID_START_FLAG",
        "startSimulator must be a boolean value.",
      );
    }

    // Persist first — simulator MUST NOT start if DB creation fails.
    const match = await createMatchFn({
      matchId,
      title,
      venue,
      format,
      ...(maxOvers !== undefined ? { maxOvers } : {}),
    });

    if (!startSimulator) {
      return {
        match,
        simulator: simulatorService.getStatus(match.matchId),
      };
    }

    const started = await startMatchSimulator(match.matchId, {
      intervalMs,
      outcomeGenerator,
      logger,
    });

    if (!started.simulator || !started.simulator.running) {
      throw createLifecycleError(
        500,
        "SIMULATOR_START_FAILED",
        "Match was created, but its simulator could not be started automatically.",
      );
    }

    return {
      match: started.match,
      simulator: started.simulator,
    };
  }

  /**
   * Recovers all eligible live matches after a backend restart.
   * Idempotent under repeated or concurrent invocations; never crashes startup
   * if one match fails and never restarts completed/legacy matches.
   */
  async function recoverLiveMatchSimulators({
    logger = console,
    intervalMs,
  } = {}) {
    if (recoveryPromise) {
      return recoveryPromise;
    }

    recoveryPromise = (async () => {
      const summary = {
        started: [],
        alreadyRunning: [],
        skipped: [],
        failed: [],
      };

      const liveMatches = await matchModel
        .find({ status: "live" })
        .sort({ createdAt: 1 })
        .lean();

      for (const match of liveMatches) {
        if (!isMatchEligibleForSimulation(match)) {
          summary.skipped.push(match.matchId);
          logger.log(
            `[Lifecycle] Skipping ineligible match "${match.matchId}" (status=${match.status}, innings=${match.currentInnings}).`,
          );
          continue;
        }

        try {
          await scorePendingFn(match.matchId).catch((error) => {
            logger.error(
              `[Predictions:${match.matchId}] Startup sweep failed: ${error?.name || "Error"}`,
            );
          });

          const result = await startMatchSimulator(match.matchId, {
            logger,
            intervalMs,
          });
          if (result.startedNow) {
            summary.started.push(match.matchId);
            logger.log(
              `[Lifecycle] Resumed simulator for live match "${match.matchId}".`,
            );
          } else {
            summary.alreadyRunning.push(match.matchId);
          }
        } catch (error) {
          summary.failed.push({
            matchId: match.matchId,
            reason: error?.code || error?.name || "Error",
          });
          logger.error(
            `[Lifecycle] Failed to start simulator for "${match.matchId}": ${error?.code || error?.name || "Error"}`,
          );
        }
      }

      return summary;
    })();

    try {
      return await recoveryPromise;
    } finally {
      recoveryPromise = null;
    }
  }

  return {
    createAndStartMatch,
    recoverLiveMatchSimulators,
    startMatchSimulator,
  };
}

const defaultMatchLifecycleService = createMatchLifecycleService();

module.exports = defaultMatchLifecycleService;
module.exports.createMatchLifecycleService = createMatchLifecycleService;
module.exports.isMatchEligibleForSimulation = isMatchEligibleForSimulation;
