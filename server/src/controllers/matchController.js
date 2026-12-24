const {
  createAndStartMatch,
  startMatchSimulator,
} = require("../services/matchLifecycleService");
const {
  getBallsByMatch,
  getMatchWithScore,
  listMatchesWithScores,
} = require("../services/matchService");
const simulatorService = require("../services/simulatorService");

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_BALL_LIMIT = 50;
const MAX_BALL_LIMIT = 200;
const ALLOWED_SIMULATE_ACTIONS = ["start", "stop", "step", "status"];

function isValidMatchId(matchId) {
  return typeof matchId === "string" && MATCH_ID_PATTERN.test(matchId);
}

function parseNonNegativeInteger(value) {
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

async function listMatches(req, res) {
  const matches = await listMatchesWithScores();
  return res.json({
    success: true,
    count: matches.length,
    matches,
  });
}

async function getMatch(req, res) {
  const { id } = req.params;
  if (!isValidMatchId(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid match ID.",
    });
  }

  const match = await getMatchWithScore(id);
  if (!match) {
    return res.status(404).json({
      success: false,
      message: "Match not found.",
    });
  }

  return res.json({
    success: true,
    match,
    simulator: simulatorService.getStatus(id),
  });
}

async function getMatchBalls(req, res) {
  const { id } = req.params;
  if (!isValidMatchId(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid match ID.",
    });
  }

  const sinceParsed = parseNonNegativeInteger(req.query.since);
  if (!sinceParsed.valid) {
    return res.status(400).json({
      success: false,
      message: 'Query parameter "since" must be a non-negative integer.',
    });
  }

  const limitParsed = parseNonNegativeInteger(req.query.limit);
  if (
    !limitParsed.valid ||
    (limitParsed.value !== undefined &&
      (limitParsed.value < 1 || limitParsed.value > MAX_BALL_LIMIT))
  ) {
    return res.status(400).json({
      success: false,
      message: `Query parameter "limit" must be an integer between 1 and ${MAX_BALL_LIMIT}.`,
    });
  }

  const since = sinceParsed.value ?? 0;
  const limit = limitParsed.value ?? DEFAULT_BALL_LIMIT;

  const match = await getMatchWithScore(id);
  if (!match) {
    return res.status(404).json({
      success: false,
      message: "Match not found.",
    });
  }

  const { balls, hasMore } = await getBallsByMatch(id, { since, limit });
  return res.json({
    success: true,
    matchId: id,
    since,
    limit,
    count: balls.length,
    hasMore,
    balls,
  });
}

async function simulateMatch(req, res) {
  const { id } = req.params;
  if (!isValidMatchId(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid match ID.",
    });
  }

  const rawAction = req.body?.action;
  const action = rawAction === undefined ? "step" : rawAction;
  if (
    typeof action !== "string" ||
    !ALLOWED_SIMULATE_ACTIONS.includes(action)
  ) {
    return res.status(400).json({
      success: false,
      message: `Invalid action. Allowed actions: ${ALLOWED_SIMULATE_ACTIONS.join(", ")}.`,
    });
  }

  const existingMatch = await getMatchWithScore(id);
  if (!existingMatch) {
    return res.status(404).json({
      success: false,
      message: "Match not found.",
    });
  }

  if (action === "start") {
    try {
      const { match, simulator } = await startMatchSimulator(id);
      return res.json({
        success: true,
        action,
        simulator,
        match,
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

  if (action === "stop") {
    const simulator = simulatorService.stop(id);
    return res.json({
      success: true,
      action,
      simulator,
      match: existingMatch,
    });
  }

  if (action === "status") {
    return res.json({
      success: true,
      action,
      simulator: simulatorService.getStatus(id),
      match: existingMatch,
    });
  }

  if (existingMatch.status === "completed") {
    return res.status(409).json({
      success: false,
      code: "MATCH_COMPLETED",
      message: existingMatch.result || "Match is already completed.",
    });
  }

  try {
    const { ball, match } = await simulatorService.step(id);
    return res.json({
      success: true,
      action,
      ball,
      match,
      simulator: simulatorService.getStatus(id),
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

async function createMatch(req, res) {
  const { matchId, title, venue, maxOvers, startSimulator = true } =
    req.body || {};

  try {
    const { match, simulator } = await createAndStartMatch({
      matchId,
      title,
      venue,
      ...(maxOvers !== undefined ? { maxOvers } : {}),
      startSimulator,
    });

    return res.status(201).json({
      success: true,
      match,
      simulator,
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

module.exports = {
  DEFAULT_BALL_LIMIT,
  MAX_BALL_LIMIT,
  createMatch,
  getMatch,
  getMatchBalls,
  listMatches,
  simulateMatch,
};
