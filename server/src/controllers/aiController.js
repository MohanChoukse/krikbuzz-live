const Match = require("../models/Match");
const { getModuleDiagnostics } = require("../services/aiProvider");
const defaultAskMatchService = require("../services/askMatchService");
const defaultCommentaryService = require("../services/commentaryService");
const {
  getCommentaryByMatch,
  getCommentaryStatsByMatch,
} = require("../services/commentaryService");
const defaultMatchSummaryService = require("../services/matchSummaryService");
const { isValidMatchId } = require("../services/websocketService");

const DEFAULT_COMMENTARY_LIMIT = 50;
const MAX_COMMENTARY_LIMIT = 100;

function parseNonNegativeInt(value) {
  if (value === undefined) {
    return { valid: true, value: undefined };
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return { valid: false, value: null };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { valid: false, value: null };
  }
  return { valid: true, value: parsed };
}

function createAIController({
  askMatchService = defaultAskMatchService,
  fetchCommentary = getCommentaryByMatch,
  fetchCommentaryStats = getCommentaryStatsByMatch,
  matchSummaryService = defaultMatchSummaryService,
  commentaryService = defaultCommentaryService,
  diagnosticsProvider = getModuleDiagnostics,
} = {}) {
  async function getCommentary(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID.",
      });
    }

    const sinceParsed = parseNonNegativeInt(req.query.sinceSeq);
    if (!sinceParsed.valid) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "sinceSeq" must be a non-negative integer.',
      });
    }

    const limitParsed = parseNonNegativeInt(req.query.limit);
    if (
      !limitParsed.valid ||
      (limitParsed.value !== undefined &&
        (limitParsed.value < 1 || limitParsed.value > MAX_COMMENTARY_LIMIT))
    ) {
      return res.status(400).json({
        success: false,
        message: `Query parameter "limit" must be an integer between 1 and ${MAX_COMMENTARY_LIMIT}.`,
      });
    }

    const rawOrder = req.query.order;
    const order = rawOrder === undefined ? "desc" : rawOrder;
    if (order !== "asc" && order !== "desc") {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "order" must be "asc" or "desc".',
      });
    }

    const matchExists = await Match.exists({ matchId: id });
    if (!matchExists) {
      return res.status(404).json({
        success: false,
        message: "Match not found.",
      });
    }

    const sinceSeq = sinceParsed.value ?? 0;
    const limit = limitParsed.value ?? DEFAULT_COMMENTARY_LIMIT;
    const [commentary, stats] = await Promise.all([
      fetchCommentary(id, { sinceSeq, limit, order }),
      fetchCommentaryStats(id),
    ]);

    return res.json({
      success: true,
      matchId: id,
      order,
      sinceSeq,
      limit,
      count: commentary.length,
      stats,
      commentary,
    });
  }

  async function askMatch(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID.",
      });
    }

    try {
      const result = await askMatchService.answerQuestion({
        matchId: id,
        question: req.body?.question,
      });

      return res.json({
        success: true,
        answer: result.answer,
        matchId: result.matchId,
        contextAvailable: result.contextAvailable,
      });
    } catch (error) {
      if (error && error.statusCode) {
        if (error.retryAfterSeconds) {
          res.set("Retry-After", String(error.retryAfterSeconds));
        }
        return res.status(error.statusCode).json({
          success: false,
          ...(error.code ? { code: error.code } : {}),
          ...(error.retryAfterSeconds
            ? { retryAfterSeconds: error.retryAfterSeconds }
            : {}),
          ...(error.quotaCategory
            ? { quotaCategory: error.quotaCategory }
            : {}),
          ...(error.cooldownSource
            ? { cooldownSource: error.cooldownSource }
            : {}),
          message: error.message,
        });
      }
      throw error;
    }
  }

  async function getSummaries(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({ success: false, message: "Invalid match ID." });
    }

    const cycleParsed = parseNonNegativeInt(req.query.cycleNumber);
    if (
      !cycleParsed.valid ||
      (cycleParsed.value !== undefined && cycleParsed.value < 1)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "cycleNumber" must be a positive integer.',
      });
    }

    const matchExists = await Match.exists({ matchId: id });
    if (!matchExists) {
      return res.status(404).json({ success: false, message: "Match not found." });
    }

    const summaries = await matchSummaryService.getSummariesByMatch(id, {
      cycleNumber: cycleParsed.value ?? null,
    });

    return res.json({
      success: true,
      matchId: id,
      count: summaries.length,
      summaries,
    });
  }

  async function generateSummary(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({ success: false, message: "Invalid match ID." });
    }

    const { milestoneType, cycleNumber, forceRetry } = req.body || {};
    try {
      const result = await matchSummaryService.generateMilestoneSummary({
        matchId: id,
        milestoneType,
        ...(cycleNumber !== undefined ? { cycleNumber } : {}),
        forceRetry: Boolean(forceRetry),
      });

      if (result.ok === false) {
        return res.status(result.statusCode || 503).json({
          success: false,
          summary: result.summary,
          message: result.message,
        });
      }

      return res.status(result.reused ? 200 : 201).json({
        success: true,
        reused: Boolean(result.reused),
        summary: result.summary,
      });
    } catch (error) {
      if (error && error.statusCode) {
        return res.status(error.statusCode).json({
          success: false,
          ...(error.code ? { code: error.code } : {}),
          message: error.message,
        });
      }
      throw error;
    }
  }

  async function getAdminAIMetrics(_req, res) {
    const commentaryStats =
      commentaryService && typeof commentaryService.getStats === "function"
        ? await commentaryService.getStats()
        : { queuedCount: 0 };
    const diagnostics = diagnosticsProvider({
      extraQueueSizes: {
        commentary: commentaryStats.queuedCount || 0,
      },
    });
    return res.json({
      success: true,
      commentary: commentaryStats,
      ...diagnostics,
    });
  }

  async function controlCommentaryBackfill(req, res) {
    const { action, matchId, batchSize, maxBalls } = req.body || {};
    if (typeof matchId !== "string" || !isValidMatchId(matchId)) {
      return res.status(400).json({
        success: false,
        message: "A valid matchId is required.",
      });
    }

    try {
      let result;
      if (action === "start") {
        const safeMaxBalls = maxBalls === undefined ? 100 : Number(maxBalls);
        const safeBatchSize = batchSize === undefined ? 20 : Number(batchSize);
        if (
          !Number.isInteger(safeMaxBalls) ||
          safeMaxBalls < 1 ||
          safeMaxBalls > 1000 ||
          !Number.isInteger(safeBatchSize) ||
          safeBatchSize < 1 ||
          safeBatchSize > 50
        ) {
          return res.status(400).json({
            success: false,
            message: "maxBalls must be 1-1000 and batchSize must be 1-50.",
          });
        }
        result = await commentaryService.startBackfill({
          matchId,
          maxBalls: safeMaxBalls,
          batchSize: safeBatchSize,
        });
      } else if (action === "pause") {
        result = await commentaryService.pauseBackfill(matchId);
      } else if (action === "resume") {
        const safeMaxBalls = maxBalls === undefined ? 100 : Number(maxBalls);
        const safeBatchSize = batchSize === undefined ? undefined : Number(batchSize);
        if (
          !Number.isInteger(safeMaxBalls) ||
          safeMaxBalls < 1 ||
          safeMaxBalls > 1000 ||
          (safeBatchSize !== undefined &&
            (!Number.isInteger(safeBatchSize) || safeBatchSize < 1 || safeBatchSize > 50))
        ) {
          return res.status(400).json({
            success: false,
            message: "maxBalls must be 1-1000 and batchSize must be 1-50.",
          });
        }
        result = await commentaryService.resumeBackfill({
          matchId,
          maxBalls: safeMaxBalls,
          ...(safeBatchSize === undefined ? {} : { batchSize: safeBatchSize }),
        });
      } else if (action === "retry-failed") {
        result = await commentaryService.retryFailedJobs({ matchId });
      } else {
        return res.status(400).json({
          success: false,
          message: "action must be start, pause, resume, or retry-failed.",
        });
      }

      if (!result) {
        return res.status(409).json({
          success: false,
          message: "No matching backfill state is available for that action.",
        });
      }
      return res.json({ success: true, result });
    } catch (error) {
      if (error instanceof TypeError) {
        return res.status(400).json({ success: false, message: error.message });
      }
      throw error;
    }
  }

  return {
    askMatch,
    controlCommentaryBackfill,
    generateSummary,
    getAdminAIMetrics,
    getCommentary,
    getSummaries,
  };
}

const defaultAIController = createAIController();

module.exports = defaultAIController;
module.exports.createAIController = createAIController;
