const Match = require("../models/Match");
const defaultAskMatchService = require("../services/askMatchService");
const { getCommentaryByMatch } = require("../services/commentaryService");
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
    const commentary = await fetchCommentary(id, { sinceSeq, limit, order });

    return res.json({
      success: true,
      matchId: id,
      order,
      sinceSeq,
      limit,
      count: commentary.length,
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
          message: error.message,
        });
      }
      throw error;
    }
  }

  return {
    askMatch,
    getCommentary,
  };
}

const defaultAIController = createAIController();

module.exports = defaultAIController;
module.exports.createAIController = createAIController;
