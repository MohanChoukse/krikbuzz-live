const { EXTRA_TYPES, WICKET_TYPES } = require("../models/Ball");

const BALLS_PER_OVER = 6;

function isLegalExtraType(extraType = "none") {
  return extraType !== "wide" && extraType !== "no-ball";
}

function formatOvers(legalBalls) {
  const safeBalls = Math.max(0, Math.floor(Number(legalBalls) || 0));
  const completedOvers = Math.floor(safeBalls / BALLS_PER_OVER);
  const ballInOver = safeBalls % BALLS_PER_OVER;
  return `${completedOvers}.${ballInOver}`;
}

function calculateRunRate(totalRuns, legalBalls) {
  const safeRuns = Math.max(0, Number(totalRuns) || 0);
  const safeBalls = Math.max(0, Math.floor(Number(legalBalls) || 0));
  if (safeBalls === 0) {
    return 0;
  }
  const overs = safeBalls / BALLS_PER_OVER;
  return Number((safeRuns / overs).toFixed(2));
}

/**
 * Given legal balls bowled so far in the innings, returns the over (0-indexed)
 * and ball slot (1..6) for the next delivery.
 */
function calculateOverAndBall(legalBallsBefore) {
  const safeBalls = Math.max(0, Math.floor(Number(legalBallsBefore) || 0));
  return {
    over: Math.floor(safeBalls / BALLS_PER_OVER),
    ball: (safeBalls % BALLS_PER_OVER) + 1,
  };
}

/**
 * Validates and normalizes a raw delivery outcome so that legalDelivery,
 * totalRuns, extras, and wicketType always satisfy cricket rules.
 */
function normalizeDelivery(rawDelivery = {}) {
  const runs = rawDelivery.runs ?? 0;
  const extras = rawDelivery.extras ?? 0;
  const extraType = rawDelivery.extraType ?? "none";
  const wicket = Boolean(rawDelivery.wicket);
  const wicketType = wicket ? rawDelivery.wicketType ?? "caught" : null;

  if (!Number.isInteger(runs) || runs < 0) {
    throw new Error("runs must be a non-negative integer.");
  }

  if (!Number.isInteger(extras) || extras < 0) {
    throw new Error("extras must be a non-negative integer.");
  }

  if (!EXTRA_TYPES.includes(extraType)) {
    throw new Error(`Invalid extraType: ${extraType}`);
  }

  if (extraType !== "none" && extras === 0) {
    throw new Error(`extraType "${extraType}" requires extras >= 1.`);
  }

  if (extraType === "none" && extras !== 0) {
    throw new Error('extraType "none" must have extras equal to 0.');
  }

  if (wicket && !WICKET_TYPES.includes(wicketType)) {
    throw new Error(`Invalid wicketType: ${wicketType}`);
  }

  const legalDelivery = isLegalExtraType(extraType);
  const totalRuns = runs + extras;

  return {
    runs,
    extras,
    extraType,
    wicket,
    wicketType,
    legalDelivery,
    totalRuns,
  };
}

function createEmptyScore(innings = 1) {
  return {
    innings,
    runs: 0,
    batRuns: 0,
    wickets: 0,
    legalBalls: 0,
    totalDeliveries: 0,
    completedOvers: 0,
    ballInOver: 0,
    over: "0.0",
    runRate: 0,
    extras: {
      total: 0,
      wides: 0,
      noBalls: 0,
      byes: 0,
      legByes: 0,
    },
    lastSeq: 0,
  };
}

/**
 * Applies a single delivery to a score summary object, returning a new summary.
 * Never double-counts extras and only advances legalBalls on legal deliveries.
 */
function applyBallToScore(currentScore, rawBall) {
  const base = currentScore || createEmptyScore(rawBall?.innings || 1);
  const batRuns = Number(rawBall.runs) || 0;
  const extraRuns = Number(rawBall.extras) || 0;
  const extraType = rawBall.extraType || "none";
  const legalDelivery =
    typeof rawBall.legalDelivery === "boolean"
      ? rawBall.legalDelivery
      : isLegalExtraType(extraType);
  const isWicket = Boolean(rawBall.wicket);
  const seq = Number(rawBall.seq) || 0;

  // Compute delivery total from separate bat + extra components to avoid double-counting.
  const deliveryRuns = batRuns + extraRuns;

  const extras = {
    total: base.extras.total + extraRuns,
    wides: base.extras.wides + (extraType === "wide" ? extraRuns : 0),
    noBalls: base.extras.noBalls + (extraType === "no-ball" ? extraRuns : 0),
    byes: base.extras.byes + (extraType === "bye" ? extraRuns : 0),
    legByes: base.extras.legByes + (extraType === "leg-bye" ? extraRuns : 0),
  };

  const runs = base.runs + deliveryRuns;
  const totalBatRuns = base.batRuns + batRuns;
  const wickets = base.wickets + (isWicket ? 1 : 0);
  const legalBalls = base.legalBalls + (legalDelivery ? 1 : 0);
  const totalDeliveries = base.totalDeliveries + 1;
  const completedOvers = Math.floor(legalBalls / BALLS_PER_OVER);
  const ballInOver = legalBalls % BALLS_PER_OVER;

  return {
    innings: base.innings,
    runs,
    batRuns: totalBatRuns,
    wickets,
    legalBalls,
    totalDeliveries,
    completedOvers,
    ballInOver,
    over: `${completedOvers}.${ballInOver}`,
    runRate: calculateRunRate(runs, legalBalls),
    extras,
    lastSeq: Math.max(base.lastSeq, seq),
  };
}

/**
 * Calculates complete innings score from an array of ball documents/objects.
 * Single source of truth used by services, API controllers, and unit tests.
 */
function calculateInningsScore(balls = [], innings = null) {
  const relevantBalls =
    innings === null || innings === undefined
      ? balls
      : balls.filter((ball) => ball.innings === innings);

  const initialInnings =
    innings ?? (relevantBalls.length > 0 ? relevantBalls[0].innings : 1);

  return relevantBalls.reduce(
    (score, ball) => applyBallToScore(score, ball),
    createEmptyScore(initialInnings),
  );
}

/**
 * Builds a concise factual summary label for a ball record.
 */
function describeBallOutcome(ball) {
  if (ball.wicket) {
    const label = ball.wicketType ? ball.wicketType.replace(/-/g, " ") : "out";
    if (ball.extraType === "wide") {
      return `WICKET (${label}) on wide`;
    }
    if (ball.extraType === "no-ball") {
      return `WICKET (${label}) on no-ball`;
    }
    return `WICKET (${label})`;
  }

  if (ball.extraType === "wide") {
    return ball.extras > 1 ? `${ball.extras} wides` : "Wide";
  }

  if (ball.extraType === "no-ball") {
    return ball.runs > 0 ? `No-ball + ${ball.runs} run${ball.runs === 1 ? "" : "s"}` : "No-ball";
  }

  if (ball.extraType === "bye") {
    return `${ball.extras} bye${ball.extras === 1 ? "" : "s"}`;
  }

  if (ball.extraType === "leg-bye") {
    return `${ball.extras} leg bye${ball.extras === 1 ? "" : "s"}`;
  }

  if (ball.runs === 0) return "Dot ball";
  if (ball.runs === 4) return "Four!";
  if (ball.runs === 6) return "Six!";
  return `${ball.runs} run${ball.runs === 1 ? "" : "s"}`;
}

module.exports = {
  BALLS_PER_OVER,
  applyBallToScore,
  calculateInningsScore,
  calculateOverAndBall,
  calculateRunRate,
  createEmptyScore,
  describeBallOutcome,
  formatOvers,
  isLegalExtraType,
  normalizeDelivery,
};
