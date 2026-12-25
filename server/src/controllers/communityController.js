const Match = require("../models/Match");
const defaultModerationService = require("../services/moderationService");
const {
  createChatMessage,
  getRecentChatMessages,
  validateChatMessage,
} = require("../services/chatService");
const {
  getMatchLeaderboard,
  getUserPredictionsForMatch,
  submitPrediction,
} = require("../services/predictionService");
const websocketService = require("../services/websocketService");
const { isValidMatchId } = require("../services/websocketService");

const DEFAULT_CHAT_LIMIT = 50;
const MAX_CHAT_LIMIT = 100;
const DEFAULT_LEADERBOARD_LIMIT = 50;
const MAX_LEADERBOARD_LIMIT = 100;

function parsePositiveInt(value) {
  if (value === undefined) {
    return { valid: true, value: undefined };
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return { valid: false, value: null };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { valid: false, value: null };
  }
  return { valid: true, value: parsed };
}

function createCommunityController({
  moderationService = defaultModerationService,
  eventPublisher = (matchId, payload) =>
    websocketService.publishEvent(matchId, payload),
} = {}) {
  async function getChatMessages(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID.",
      });
    }

    const limitParsed = parsePositiveInt(req.query.limit);
    if (!limitParsed.valid || (limitParsed.value ?? 1) > MAX_CHAT_LIMIT) {
      return res.status(400).json({
        success: false,
        message: `Query parameter "limit" must be an integer between 1 and ${MAX_CHAT_LIMIT}.`,
      });
    }

    const matchExists = await Match.exists({ matchId: id });
    if (!matchExists) {
      return res.status(404).json({
        success: false,
        message: "Match not found.",
      });
    }

    const limit = limitParsed.value ?? DEFAULT_CHAT_LIMIT;
    const before =
      typeof req.query.before === "string" ? req.query.before : undefined;
    const messages = await getRecentChatMessages(id, { limit, before });

    return res.json({
      success: true,
      matchId: id,
      count: messages.length,
      messages,
    });
  }

  async function postChatMessage(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID.",
      });
    }

    const validation = validateChatMessage(req.body?.message);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: validation.message,
      });
    }

    const matchExists = await Match.exists({ matchId: id });
    if (!matchExists) {
      return res.status(404).json({
        success: false,
        message: "Match not found.",
      });
    }

    const moderation = await moderationService.moderateMessage(validation.value);
    if (!moderation.allowed) {
      const status = moderation.statusCode || 422;
      return res.status(status).json({
        success: false,
        code: status === 422 ? "MODERATION_REJECTED" : "MODERATION_UNAVAILABLE",
        category: moderation.category,
        message: moderation.reason,
      });
    }

    const savedMessage = await createChatMessage({
      matchId: id,
      user: req.user,
      message: validation.value,
    });

    eventPublisher(id, {
      type: "chat_message",
      matchId: id,
      message: savedMessage,
    });

    return res.status(201).json({
      success: true,
      message: savedMessage,
    });
  }

  async function createPrediction(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID.",
      });
    }

    const { innings, over, bucket, cycleNumber } = req.body || {};
    try {
      const prediction = await submitPrediction({
        matchId: id,
        user: req.user,
        innings,
        over,
        bucket,
        ...(cycleNumber !== undefined ? { cycleNumber } : {}),
      });

      return res.status(201).json({
        success: true,
        prediction,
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

  async function getMyPredictions(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID.",
      });
    }

    const cycleParsed = parsePositiveInt(req.query.cycleNumber);
    if (!cycleParsed.valid) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "cycleNumber" must be a positive integer.',
      });
    }

    const matchExists = await Match.exists({ matchId: id });
    if (!matchExists) {
      return res.status(404).json({
        success: false,
        message: "Match not found.",
      });
    }

    const predictions = await getUserPredictionsForMatch(
      id,
      req.user.id,
      cycleParsed.value ?? null,
    );
    return res.json({
      success: true,
      matchId: id,
      count: predictions.length,
      predictions,
    });
  }

  async function getLeaderboard(req, res) {
    const { id } = req.params;
    if (!isValidMatchId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID.",
      });
    }

    const limitParsed = parsePositiveInt(req.query.limit);
    if (!limitParsed.valid || (limitParsed.value ?? 1) > MAX_LEADERBOARD_LIMIT) {
      return res.status(400).json({
        success: false,
        message: `Query parameter "limit" must be an integer between 1 and ${MAX_LEADERBOARD_LIMIT}.`,
      });
    }

    const cycleParsed = parsePositiveInt(req.query.cycleNumber);
    if (!cycleParsed.valid) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter "cycleNumber" must be a positive integer.',
      });
    }

    const matchExists = await Match.exists({ matchId: id });
    if (!matchExists) {
      return res.status(404).json({
        success: false,
        message: "Match not found.",
      });
    }

    const limit = limitParsed.value ?? DEFAULT_LEADERBOARD_LIMIT;
    const cycleNumber = cycleParsed.value ?? null;
    const leaderboard = await getMatchLeaderboard(id, {
      limit,
      cycleNumber,
    });

    return res.json({
      success: true,
      matchId: id,
      cycleNumber,
      count: leaderboard.length,
      leaderboard,
    });
  }

  return {
    createPrediction,
    getChatMessages,
    getLeaderboard,
    getMyPredictions,
    postChatMessage,
  };
}

const defaultCommunityController = createCommunityController();

module.exports = defaultCommunityController;
module.exports.createCommunityController = createCommunityController;
