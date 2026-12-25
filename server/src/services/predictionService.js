const Ball = require("../models/Ball");
const Match = require("../models/Match");
const Prediction = require("../models/Prediction");
const { PREDICTION_BUCKETS } = require("../models/Prediction");
const { BALLS_PER_OVER, calculateInningsScore } = require("./scoringService");
const { getCycleQuery } = require("./matchService");

const BUCKET_INDEX = {
  "0-5": 0,
  "6-10": 1,
  "11+": 2,
};

const POINTS_EXACT = 10;
const POINTS_ADJACENT = 3;
const POINTS_INCORRECT = 0;

function getRunsBucket(runs) {
  const safeRuns = Math.max(0, Number(runs) || 0);
  if (safeRuns <= 5) return "0-5";
  if (safeRuns <= 10) return "6-10";
  return "11+";
}

function calculatePredictionPoints(predictedBucket, actualBucket) {
  const predIndex = BUCKET_INDEX[predictedBucket];
  const actualIndex = BUCKET_INDEX[actualBucket];
  if (predIndex === undefined || actualIndex === undefined) {
    throw new Error("Invalid prediction bucket.");
  }

  const distance = Math.abs(predIndex - actualIndex);
  if (distance === 0) {
    return { points: POINTS_EXACT, isExact: true };
  }
  if (distance === 1) {
    return { points: POINTS_ADJACENT, isExact: false };
  }
  return { points: POINTS_INCORRECT, isExact: false };
}

/**
 * Computes total runs (including extras) and completion status for a single over
 * strictly by delegating to the shared cricket scoringService.
 */
function calculateOverRunsAndCompletion(overBalls = []) {
  const score = calculateInningsScore(overBalls);
  const completed = score.legalBalls >= BALLS_PER_OVER;
  return {
    completed,
    legalBalls: score.legalBalls,
    totalDeliveries: score.totalDeliveries,
    totalRuns: score.runs,
    extras: score.extras.total,
    bucket: getRunsBucket(score.runs),
  };
}

function formatPredictionDTO(doc) {
  return {
    id: doc._id ? doc._id.toString() : undefined,
    matchId: doc.matchId,
    cycleNumber: doc.cycleNumber ?? 1,
    userId: doc.userId ? doc.userId.toString() : undefined,
    username: doc.username,
    innings: doc.innings,
    over: doc.over,
    bucket: doc.bucket,
    scored: Boolean(doc.scored),
    actualRuns: doc.actualRuns ?? null,
    actualBucket: doc.actualBucket ?? null,
    pointsAwarded: doc.pointsAwarded ?? 0,
    isExact: Boolean(doc.isExact),
    scoredAt: doc.scoredAt ?? null,
    createdAt: doc.createdAt,
  };
}

function createHttpError(statusCode, message, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) {
    error.code = code;
  }
  return error;
}

/**
 * Validates and persists a fan's prediction for an upcoming (not-yet-started) over.
 * Over values are 0-based to match Ball.over and scoringService.calculateOverAndBall.
 */
async function submitPrediction({
  matchId,
  user,
  innings,
  over,
  bucket,
  cycleNumber,
}) {
  if (!Number.isInteger(innings) || innings < 1) {
    throw createHttpError(400, "Innings must be a positive integer.");
  }

  if (!Number.isInteger(over) || over < 0) {
    throw createHttpError(400, "Over must be a non-negative integer.");
  }

  if (
    cycleNumber !== undefined &&
    (!Number.isInteger(cycleNumber) || cycleNumber < 1)
  ) {
    throw createHttpError(400, "Cycle number must be a positive integer.", "INVALID_CYCLE");
  }

  if (typeof bucket !== "string" || !PREDICTION_BUCKETS.includes(bucket)) {
    throw createHttpError(
      400,
      `Invalid prediction bucket. Allowed values: ${PREDICTION_BUCKETS.join(", ")}.`,
    );
  }

  const match = await Match.findOne({ matchId }).lean();
  if (!match) {
    throw createHttpError(404, "Match not found.");
  }

  if (match.status === "completed") {
    throw createHttpError(
      409,
      "Predictions are closed because this match has completed.",
      "MATCH_COMPLETED",
    );
  }

  const activeCycle = match.cycleNumber ?? 1;
  const targetCycle = cycleNumber ?? activeCycle;
  if (targetCycle < activeCycle) {
    throw createHttpError(
      409,
      `Predictions for cycle ${targetCycle} are closed because cycle ${activeCycle} is now active.`,
      "CYCLE_COMPLETED",
    );
  }
  if (targetCycle > activeCycle) {
    throw createHttpError(
      400,
      `Cannot submit prediction for future cycle ${targetCycle}. Active cycle is ${activeCycle}.`,
      "INVALID_CYCLE",
    );
  }

  const maxInnings = match.maxInnings ?? 2;
  const maxOvers = match.maxOvers ?? 20;

  if (innings > maxInnings) {
    throw createHttpError(
      400,
      `Invalid innings. A T20 match has at most ${maxInnings} innings.`,
      "INVALID_INNINGS",
    );
  }

  if (over >= maxOvers) {
    throw createHttpError(
      400,
      `Invalid over. Overs are 0-based (0 to ${maxOvers - 1}) for a ${maxOvers}-over innings.`,
      "INVALID_OVER",
    );
  }

  if (innings < match.currentInnings) {
    throw createHttpError(
      409,
      "Predictions are locked because this innings has already ended.",
      "OVER_LOCKED",
    );
  }

  const cycleFilter = getCycleQuery(targetCycle);

  // Check innings progress & whether ANY delivery (including wide/no-ball) has started this over.
  const [inningsBalls, overAlreadyStarted] = await Promise.all([
    Ball.find({ matchId, innings, ...cycleFilter })
      .select("innings seq runs extras extraType wicket legalDelivery totalRuns")
      .lean(),
    Ball.exists({ matchId, innings, over, ...cycleFilter }),
  ]);

  const inningsScore = calculateInningsScore(inningsBalls, innings);

  if (overAlreadyStarted || over < inningsScore.completedOvers) {
    throw createHttpError(
      409,
      `Predictions for over ${over + 1} (${over}.0–${over + 1}.0) are locked because the over has already started.`,
      "OVER_LOCKED",
    );
  }

  try {
    const created = await Prediction.create({
      matchId,
      cycleNumber: targetCycle,
      userId: user.id,
      username: user.name,
      innings,
      over,
      bucket,
    });
    return formatPredictionDTO(created);
  } catch (error) {
    if (error && error.code === 11000) {
      throw createHttpError(
        409,
        `You have already submitted a prediction for over ${over + 1}.`,
        "DUPLICATE_PREDICTION",
      );
    }
    throw error;
  }
}

/**
 * Scores all unscored predictions for a completed over within a specific cycle.
 * Idempotent: atomic `{ scored: false }` update prevents double-awarding points.
 */
async function scoreCompletedOver(matchId, innings, over, cycleNumber = 1) {
  const safeCycle = Number.isInteger(cycleNumber) && cycleNumber >= 1 ? cycleNumber : 1;
  const cycleFilter = getCycleQuery(safeCycle);

  const overBalls = await Ball.find({ matchId, innings, over, ...cycleFilter })
    .sort({ seq: 1 })
    .select("innings seq runs extras extraType wicket legalDelivery totalRuns")
    .lean();

  const summary = calculateOverRunsAndCompletion(overBalls);
  if (!summary.completed) {
    return {
      completed: false,
      scoredCount: 0,
      legalBalls: summary.legalBalls,
      totalRuns: summary.totalRuns,
      actualBucket: null,
      cycleNumber: safeCycle,
    };
  }

  const unscored = await Prediction.find({
    matchId,
    innings,
    over,
    ...cycleFilter,
    scored: false,
  }).lean();

  if (unscored.length === 0) {
    return {
      completed: true,
      scoredCount: 0,
      legalBalls: summary.legalBalls,
      totalRuns: summary.totalRuns,
      actualBucket: summary.bucket,
      cycleNumber: safeCycle,
    };
  }

  const scoredAt = new Date();
  let scoredCount = 0;

  for (const prediction of unscored) {
    const { points, isExact } = calculatePredictionPoints(
      prediction.bucket,
      summary.bucket,
    );

    const updateResult = await Prediction.updateOne(
      { _id: prediction._id, scored: false },
      {
        $set: {
          scored: true,
          actualRuns: summary.totalRuns,
          actualBucket: summary.bucket,
          pointsAwarded: points,
          isExact,
          scoredAt,
        },
      },
    );

    if (updateResult.modifiedCount === 1) {
      scoredCount += 1;
    }
  }

  return {
    completed: true,
    scoredCount,
    legalBalls: summary.legalBalls,
    totalRuns: summary.totalRuns,
    actualBucket: summary.bucket,
    cycleNumber: safeCycle,
  };
}

async function getUserPredictionsForMatch(matchId, userId, cycleNumber = null) {
  const filter = { matchId, userId };
  if (Number.isInteger(cycleNumber) && cycleNumber >= 1) {
    Object.assign(filter, getCycleQuery(cycleNumber));
  }
  const rows = await Prediction.find(filter)
    .sort({ cycleNumber: -1, innings: -1, over: -1 })
    .limit(100)
    .lean();

  return rows.map(formatPredictionDTO);
}

/**
 * Calculates match-specific leaderboard from persisted Prediction records.
 * Sums across all cycles by default (or a single cycle when `cycleNumber` is provided).
 * Never exposes private user fields (email, passwordHash, JWT, role).
 */
async function getMatchLeaderboard(matchId, { limit = 50, cycleNumber = null } = {}) {
  const matchFilter = { matchId };
  if (Number.isInteger(cycleNumber) && cycleNumber >= 1) {
    Object.assign(matchFilter, getCycleQuery(cycleNumber));
  }

  const aggregated = await Prediction.aggregate([
    { $match: matchFilter },
    { $sort: { createdAt: 1 } },
    {
      $group: {
        _id: "$userId",
        username: { $last: "$username" },
        totalPoints: {
          $sum: { $cond: [{ $eq: ["$scored", true] }, "$pointsAwarded", 0] },
        },
        correctPredictions: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ["$scored", true] }, { $eq: ["$isExact", true] }] },
              1,
              0,
            ],
          },
        },
        scoredPredictions: {
          $sum: { $cond: [{ $eq: ["$scored", true] }, 1, 0] },
        },
        totalPredictions: { $sum: 1 },
      },
    },
    {
      $sort: {
        totalPoints: -1,
        correctPredictions: -1,
        totalPredictions: 1,
        username: 1,
      },
    },
    { $limit: limit },
    {
      $project: {
        _id: 0,
        userId: { $toString: "$_id" },
        username: 1,
        totalPoints: 1,
        correctPredictions: 1,
        scoredPredictions: 1,
        totalPredictions: 1,
      },
    },
  ]);

  return aggregated.map((entry, index) => ({
    rank: index + 1,
    userId: entry.userId,
    username: entry.username,
    totalPoints: entry.totalPoints,
    correctPredictions: entry.correctPredictions,
    scoredPredictions: entry.scoredPredictions,
    totalPredictions: entry.totalPredictions,
  }));
}

/**
 * Safely scores any unscored predictions for already-completed overs (e.g. on server restart).
 * Idempotent because scoreCompletedOver uses `{ _id, scored: false }`.
 */
async function scorePendingCompletedOvers(matchId) {
  const pendingOvers = await Prediction.aggregate([
    { $match: { matchId, scored: false } },
    {
      $group: {
        _id: {
          cycleNumber: { $ifNull: ["$cycleNumber", 1] },
          innings: "$innings",
          over: "$over",
        },
      },
    },
  ]);

  let totalScored = 0;
  for (const group of pendingOvers) {
    const result = await scoreCompletedOver(
      matchId,
      group._id.innings,
      group._id.over,
      group._id.cycleNumber,
    );
    totalScored += result.scoredCount;
  }
  return totalScored;
}

module.exports = {
  POINTS_ADJACENT,
  POINTS_EXACT,
  POINTS_INCORRECT,
  PREDICTION_BUCKETS,
  calculateOverRunsAndCompletion,
  calculatePredictionPoints,
  formatPredictionDTO,
  getMatchLeaderboard,
  getRunsBucket,
  getUserPredictionsForMatch,
  scoreCompletedOver,
  scorePendingCompletedOvers,
  submitPrediction,
};
