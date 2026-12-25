const Ball = require("../models/Ball");
const Match = require("../models/Match");
const {
  getNextSequence,
  syncSequenceFloor,
} = require("../models/SequenceCounter");
const {
  BALLS_PER_OVER,
  applyBallToScore,
  calculateInningsScore,
  calculateOverAndBall,
  describeBallOutcome,
  normalizeDelivery,
} = require("./scoringService");

const DEMO_MATCH_ID = "demo";
const WICKETS_PER_INNINGS = 10;
const MAX_INNINGS = 2;
const MAX_OVERS_PER_INNINGS = 20;
const LEGACY_COMPLETED_RESULT =
  "Legacy demo match exceeded the 2-innings T20 limit and was completed safely without deleting historical data.";

const DEMO_MATCH_TEMPLATE = {
  matchId: DEMO_MATCH_ID,
  title: "India vs Australia",
  format: "T20 Live Demo",
  venue: "Melbourne Cricket Ground",
  teams: {
    home: {
      name: "India",
      shortName: "IND",
      players: [
        "Rohit Sharma",
        "Yashasvi Jaiswal",
        "Virat Kohli",
        "Suryakumar Yadav",
        "Rishabh Pant",
        "Hardik Pandya",
        "Ravindra Jadeja",
        "Axar Patel",
        "Kuldeep Yadav",
        "Jasprit Bumrah",
        "Mohammed Siraj",
      ],
    },
    away: {
      name: "Australia",
      shortName: "AUS",
      players: [
        "Travis Head",
        "David Warner",
        "Mitchell Marsh",
        "Glenn Maxwell",
        "Marcus Stoinis",
        "Josh Inglis",
        "Tim David",
        "Pat Cummins",
        "Mitchell Starc",
        "Adam Zampa",
        "Josh Hazlewood",
      ],
    },
  },
  status: "live",
  continuousCycles: false,
  cycleNumber: 1,
  lastCompletedCycleResult: null,
  maxInnings: MAX_INNINGS,
  maxOvers: MAX_OVERS_PER_INNINGS,
  currentInnings: 1,
  firstInningsScore: null,
  target: null,
  result: null,
  score: 0,
  wickets: 0,
  legalBalls: 0,
  currentOver: "0.0",
  currentRunRate: 0,
  extras: {
    total: 0,
    wides: 0,
    noBalls: 0,
    byes: 0,
    legByes: 0,
  },
  battingTeam: "India",
  bowlingTeam: "Australia",
  currentBatsman: "Rohit Sharma",
  nonStriker: "Yashasvi Jaiswal",
  currentBowler: "Mitchell Starc",
  lastSeq: 0,
};

function getTeamByName(match, teamName) {
  if (match.teams.home.name === teamName) {
    return match.teams.home;
  }
  return match.teams.away;
}

function getOpposingTeam(match, teamName) {
  if (match.teams.home.name === teamName) {
    return match.teams.away;
  }
  return match.teams.home;
}

function pickNextBowler(bowlingTeam, currentBowler, overIndex) {
  const bowlers = bowlingTeam.players.slice(-5);
  if (bowlers.length === 0) {
    return currentBowler;
  }
  return bowlers[overIndex % bowlers.length];
}

function pickNextBatter(battingTeam, wicketsCount, nonStriker) {
  const players = battingTeam.players;
  if (players.length === 0) {
    return nonStriker || "Batter";
  }
  const nextIndex = Math.min(players.length - 1, wicketsCount + 1);
  const candidate = players[nextIndex];
  if (candidate === nonStriker) {
    return players[(nextIndex + 1) % players.length];
  }
  return candidate;
}

function getCycleQuery(cycleNumber = 1) {
  const safeCycle = Number.isInteger(cycleNumber) && cycleNumber >= 1 ? cycleNumber : 1;
  if (safeCycle === 1) {
    return {
      $or: [
        { cycleNumber: 1 },
        { cycleNumber: { $exists: false } },
        { cycleNumber: null },
      ],
    };
  }
  return { cycleNumber: safeCycle };
}

function formatBallDTO(ball) {
  return {
    id: ball._id ? ball._id.toString() : undefined,
    matchId: ball.matchId,
    seq: ball.seq,
    cycleNumber: ball.cycleNumber ?? 1,
    innings: ball.innings,
    over: ball.over,
    ball: ball.ball,
    batter: ball.batter,
    bowler: ball.bowler,
    runs: ball.runs,
    extras: ball.extras,
    extraType: ball.extraType,
    wicket: ball.wicket,
    wicketType: ball.wicketType ?? null,
    legalDelivery: ball.legalDelivery,
    totalRuns: ball.totalRuns,
    summary: describeBallOutcome(ball),
    timestamp: ball.timestamp,
  };
}

function formatMatchDTO(match, calculatedScore) {
  return {
    matchId: match.matchId,
    title: match.title,
    format: match.format,
    venue: match.venue,
    teams: {
      home: {
        name: match.teams.home.name,
        shortName: match.teams.home.shortName,
      },
      away: {
        name: match.teams.away.name,
        shortName: match.teams.away.shortName,
      },
    },
    status: match.status,
    continuousCycles: Boolean(match.continuousCycles),
    cycleNumber: match.cycleNumber ?? 1,
    lastCompletedCycleResult: match.lastCompletedCycleResult ?? null,
    maxInnings: match.maxInnings ?? MAX_INNINGS,
    maxOvers: match.maxOvers ?? MAX_OVERS_PER_INNINGS,
    currentInnings: match.currentInnings,
    firstInningsScore: match.firstInningsScore ?? null,
    target: match.target ?? null,
    result: match.result ?? null,
    score: calculatedScore.runs,
    batRuns: calculatedScore.batRuns,
    wickets: calculatedScore.wickets,
    legalBalls: calculatedScore.legalBalls,
    totalDeliveries: calculatedScore.totalDeliveries,
    currentOver: calculatedScore.over,
    currentRunRate: calculatedScore.runRate,
    extras: calculatedScore.extras,
    battingTeam: match.battingTeam,
    bowlingTeam: match.bowlingTeam,
    currentBatsman: match.currentBatsman,
    nonStriker: match.nonStriker,
    currentBowler: match.currentBowler,
    lastSeq: Math.max(match.lastSeq || 0, calculatedScore.lastSeq || 0),
    createdAt: match.createdAt,
    updatedAt: match.updatedAt,
  };
}

async function getLatestPersistedSeq(matchId) {
  const latestBall = await Ball.findOne({ matchId })
    .sort({ seq: -1 })
    .select("seq")
    .lean();
  return latestBall ? latestBall.seq : 0;
}

function getMaxLegalBalls(match) {
  const maxOvers = match.maxOvers ?? MAX_OVERS_PER_INNINGS;
  return maxOvers * BALLS_PER_OVER;
}

function isInningsFinished(score, match, innings, target) {
  const maxLegalBalls = getMaxLegalBalls(match);
  if (score.wickets >= WICKETS_PER_INNINGS) {
    return true;
  }
  if (score.legalBalls >= maxLegalBalls) {
    return true;
  }
  if (innings === 2 && target !== null && target !== undefined && score.runs >= target) {
    return true;
  }
  return false;
}

function computeMatchResult({ battingTeamName, bowlingTeamName, innings2Score, target }) {
  if (target === null || target === undefined) {
    return "Match completed.";
  }
  const firstInningsRuns = target - 1;
  if (innings2Score.runs >= target) {
    const wicketsRemaining = Math.max(0, WICKETS_PER_INNINGS - innings2Score.wickets);
    return `${battingTeamName} won by ${wicketsRemaining} ${wicketsRemaining === 1 ? "wicket" : "wickets"}.`;
  }
  if (innings2Score.runs === firstInningsRuns) {
    return "Match tied.";
  }
  const runMargin = firstInningsRuns - innings2Score.runs;
  return `${bowlingTeamName} won by ${runMargin} ${runMargin === 1 ? "run" : "runs"}.`;
}

function createMatchCompletedError(message = "Match is already completed.") {
  const error = new Error(message);
  error.statusCode = 409;
  error.code = "MATCH_COMPLETED";
  return error;
}

/**
 * Idempotently creates the persistent demo match if missing and ensures the
 * atomic sequence counter is never behind any persisted ball.
 * Never deletes historical balls, predictions, or chat messages.
 * If an existing demo match exceeded the 2-innings T20 limit, marks it completed safely.
 */
async function ensureDemoMatch() {
  let match;
  try {
    match = await Match.findOneAndUpdate(
      { matchId: DEMO_MATCH_ID },
      {
        $setOnInsert: {
          ...DEMO_MATCH_TEMPLATE,
          continuousCycles: true,
        },
      },
      { upsert: true, returnDocument: "after" },
    );
  } catch (error) {
    if (error && error.code === 11000) {
      match = await Match.findOne({ matchId: DEMO_MATCH_ID });
    } else {
      throw error;
    }
  }

  const maxBallSeq = await getLatestPersistedSeq(DEMO_MATCH_ID);
  const floorSeq = Math.max(maxBallSeq, match.lastSeq || 0);
  await syncSequenceFloor(DEMO_MATCH_ID, floorSeq);

  const updates = {};
  const maxInnings = match.maxInnings ?? MAX_INNINGS;
  const needsContinuousUpgrade =
    !match.continuousCycles &&
    (match.status === "completed" || match.currentInnings > maxInnings);

  if (needsContinuousUpgrade) {
    // Transition legacy/completed `demo` into a clean new T20 cycle WITHOUT
    // deleting any historical balls, chat, predictions, or resetting lastSeq.
    const nextCycle = (match.cycleNumber || 1) + 1;
    const homeTeam = match.teams.home;
    const awayTeam = match.teams.away;
    updates.status = "live";
    updates.continuousCycles = true;
    updates.cycleNumber = nextCycle;
    updates.lastCompletedCycleResult =
      match.result || `Cycle ${match.cycleNumber || 1} archived safely.`;
    updates.currentInnings = 1;
    updates.firstInningsScore = null;
    updates.target = null;
    updates.result = null;
    updates.score = 0;
    updates.wickets = 0;
    updates.legalBalls = 0;
    updates.currentOver = "0.0";
    updates.currentRunRate = 0;
    updates.extras = { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 };
    updates.battingTeam = homeTeam.name;
    updates.bowlingTeam = awayTeam.name;
    updates.currentBatsman = homeTeam.players[0] || "Opener 1";
    updates.nonStriker = homeTeam.players[1] || "Opener 2";
    updates.currentBowler = pickNextBowler(awayTeam, "", 0);
    updates.lastSeq = floorSeq;
  } else {
    if (!match.continuousCycles) {
      updates.continuousCycles = true;
    }
    if (!match.cycleNumber) {
      updates.cycleNumber = 1;
    }
    if (floorSeq > (match.lastSeq || 0)) {
      const score = await calculateCurrentScoreFromDB(
        DEMO_MATCH_ID,
        match.currentInnings,
        match.cycleNumber ?? 1,
      );
      updates.score = score.runs;
      updates.wickets = score.wickets;
      updates.legalBalls = score.legalBalls;
      updates.currentOver = score.over;
      updates.currentRunRate = score.runRate;
      updates.extras = score.extras;
      updates.lastSeq = floorSeq;
    }
  }

  if (Object.keys(updates).length > 0) {
    match = await Match.findOneAndUpdate(
      { matchId: DEMO_MATCH_ID },
      { $set: updates },
      { returnDocument: "after" },
    );
  }

  return match;
}

async function calculateCurrentScoreFromDB(matchId, innings, cycleNumber = 1) {
  const balls = await Ball.find({
    matchId,
    innings,
    ...getCycleQuery(cycleNumber),
  })
    .sort({ seq: 1 })
    .select("innings seq runs extras extraType wicket legalDelivery totalRuns")
    .lean();

  return calculateInningsScore(balls, innings);
}

async function getMatchWithScore(matchId) {
  const match = await Match.findOne({ matchId }).lean();
  if (!match) {
    return null;
  }

  const [score, latestSeq] = await Promise.all([
    calculateCurrentScoreFromDB(
      matchId,
      match.currentInnings,
      match.cycleNumber ?? 1,
    ),
    getLatestPersistedSeq(matchId),
  ]);

  const dto = formatMatchDTO(match, score);
  dto.lastSeq = Math.max(dto.lastSeq, latestSeq);
  return dto;
}

async function listMatchesWithScores() {
  const matches = await Match.find().sort({ createdAt: 1 }).lean();
  return Promise.all(
    matches.map(async (match) => {
      const [score, latestSeq] = await Promise.all([
        calculateCurrentScoreFromDB(
          match.matchId,
          match.currentInnings,
          match.cycleNumber ?? 1,
        ),
        getLatestPersistedSeq(match.matchId),
      ]);
      const dto = formatMatchDTO(match, score);
      dto.lastSeq = Math.max(dto.lastSeq, latestSeq);
      return dto;
    }),
  );
}

async function getBallsByMatch(matchId, { since = 0, limit = 50 } = {}) {
  const rows = await Ball.find({
    matchId,
    seq: { $gt: since },
  })
    .sort({ seq: 1 })
    .limit(limit + 1)
    .lean();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    balls: page.map(formatBallDTO),
    hasMore,
  };
}

/**
 * Persists a single ball with an atomically allocated monotonic sequence number.
 * Safe under concurrent callers thanks to SequenceCounter + unique (matchId, seq) index.
 */
async function createBallWithNextSeq(matchId, ballPayload) {
  const normalized = normalizeDelivery(ballPayload);
  const seq = await getNextSequence(matchId);

  const ball = await Ball.create({
    matchId,
    seq,
    cycleNumber: ballPayload.cycleNumber ?? 1,
    innings: ballPayload.innings,
    over: ballPayload.over,
    ball: ballPayload.ball,
    batter: ballPayload.batter,
    bowler: ballPayload.bowler,
    runs: normalized.runs,
    extras: normalized.extras,
    extraType: normalized.extraType,
    wicket: normalized.wicket,
    wicketType: normalized.wicketType,
    legalDelivery: normalized.legalDelivery,
    totalRuns: normalized.totalRuns,
    timestamp: ballPayload.timestamp || new Date(),
  });

  return ball;
}

/**
 * Advances a match by one simulated delivery, persists the ball atomically,
 * recalculates match score via the shared scoring engine, enforces T20 2-innings rules
 * (10 wickets, 20 overs, or target chased in innings 2), and marks the match completed.
 */
async function generateAndPersistNextBall(matchId, outcomeGenerator) {
  const match = await Match.findOne({ matchId });
  if (!match) {
    const error = new Error(`Match "${matchId}" not found.`);
    error.statusCode = 404;
    throw error;
  }

  const maxInnings = match.maxInnings ?? MAX_INNINGS;
  const isContinuous = Boolean(match.continuousCycles);

  if (match.status === "completed") {
    throw createMatchCompletedError();
  }

  let cycleNumber = match.cycleNumber ?? 1;
  let lastCompletedCycleResult = match.lastCompletedCycleResult ?? null;
  let cycleStartedInfo = null;

  // Safety guard against legacy matches already past maxInnings (never delete history).
  if (match.currentInnings > maxInnings) {
    if (isContinuous) {
      const previousCycleNumber = cycleNumber;
      const previousCycleResult =
        match.result || `Cycle ${previousCycleNumber} archived safely.`;
      cycleNumber += 1;
      lastCompletedCycleResult = previousCycleResult;
      cycleStartedInfo = {
        previousCycleNumber,
        cycleNumber,
        previousCycleResult,
      };
    } else {
      await Match.updateOne(
        { matchId },
        {
          $set: {
            status: "completed",
            result: match.result || LEGACY_COMPLETED_RESULT,
          },
        },
      );
      throw createMatchCompletedError(LEGACY_COMPLETED_RESULT);
    }
  }

  let currentInnings = cycleStartedInfo ? 1 : match.currentInnings;
  let battingTeamName = cycleStartedInfo ? match.teams.home.name : match.battingTeam;
  let bowlingTeamName = cycleStartedInfo ? match.teams.away.name : match.bowlingTeam;
  let currentBatsman = cycleStartedInfo
    ? match.teams.home.players[0] || "Opener 1"
    : match.currentBatsman;
  let nonStriker = cycleStartedInfo
    ? match.teams.home.players[1] || "Opener 2"
    : match.nonStriker;
  let currentBowler = cycleStartedInfo
    ? pickNextBowler(match.teams.away, "", 0)
    : match.currentBowler;
  let firstInningsScore = cycleStartedInfo ? null : (match.firstInningsScore ?? null);
  let target = cycleStartedInfo ? null : (match.target ?? null);

  let scoreBefore = await calculateCurrentScoreFromDB(
    matchId,
    currentInnings,
    cycleNumber,
  );

  // Check if current innings was already finished before this delivery.
  if (!cycleStartedInfo && isInningsFinished(scoreBefore, match, currentInnings, target)) {
    if (currentInnings >= maxInnings) {
      const resultText = computeMatchResult({
        battingTeamName,
        bowlingTeamName,
        innings2Score: scoreBefore,
        target,
      });

      if (isContinuous) {
        // Begin a brand-new T20 cycle under the exact same matchId while preserving seq & history.
        const previousCycleNumber = cycleNumber;
        const previousCycleResult = `Cycle ${previousCycleNumber}: ${resultText}`;
        cycleNumber += 1;
        lastCompletedCycleResult = previousCycleResult;
        currentInnings = 1;
        firstInningsScore = null;
        target = null;
        battingTeamName = match.teams.home.name;
        bowlingTeamName = match.teams.away.name;
        currentBatsman = match.teams.home.players[0] || "Opener 1";
        nonStriker = match.teams.home.players[1] || "Opener 2";
        currentBowler = pickNextBowler(match.teams.away, "", 0);
        cycleStartedInfo = {
          previousCycleNumber,
          cycleNumber,
          previousCycleResult,
        };
        scoreBefore = await calculateCurrentScoreFromDB(
          matchId,
          currentInnings,
          cycleNumber,
        );
      } else {
        await Match.updateOne(
          { matchId },
          { $set: { status: "completed", result: resultText } },
        );
        throw createMatchCompletedError(resultText);
      }
    } else {
      // Transition from innings 1 -> innings 2 and set the chase target.
      firstInningsScore = scoreBefore.runs;
      target = firstInningsScore + 1;
      currentInnings = 2;
      const nextBattingTeam = getOpposingTeam(match, battingTeamName);
      const nextBowlingTeam = getTeamByName(match, battingTeamName);
      battingTeamName = nextBattingTeam.name;
      bowlingTeamName = nextBowlingTeam.name;
      currentBatsman = nextBattingTeam.players[0] || "Opener 1";
      nonStriker = nextBattingTeam.players[1] || "Opener 2";
      currentBowler = pickNextBowler(nextBowlingTeam, "", 0);
      scoreBefore = await calculateCurrentScoreFromDB(
        matchId,
        currentInnings,
        cycleNumber,
      );
    }
  }

  const { over, ball: ballNumber } = calculateOverAndBall(
    scoreBefore.legalBalls,
  );

  const rawOutcome = outcomeGenerator({
    matchId,
    cycleNumber,
    innings: currentInnings,
    over,
    ball: ballNumber,
    score: scoreBefore,
    battingTeam: battingTeamName,
    bowlingTeam: bowlingTeamName,
    batter: currentBatsman,
    bowler: currentBowler,
    target,
  });

  const persistedBall = await createBallWithNextSeq(matchId, {
    cycleNumber,
    innings: currentInnings,
    over,
    ball: ballNumber,
    batter: currentBatsman,
    bowler: currentBowler,
    ...rawOutcome,
  });

  const updatedScore = applyBallToScore(scoreBefore, persistedBall);
  const battingTeam = getTeamByName(match, battingTeamName);
  const bowlingTeam = getTeamByName(match, bowlingTeamName);

  // Rotate strike / incoming batter / bowler based on cricket rules.
  if (persistedBall.wicket && updatedScore.wickets < WICKETS_PER_INNINGS) {
    currentBatsman = pickNextBatter(
      battingTeam,
      updatedScore.wickets,
      nonStriker,
    );
  } else if (persistedBall.runs % 2 === 1 && nonStriker) {
    const prevStriker = currentBatsman;
    currentBatsman = nonStriker;
    nonStriker = prevStriker;
  }

  // Over completed (only triggered by a legal delivery making legalBalls % 6 === 0).
  if (
    persistedBall.legalDelivery &&
    updatedScore.legalBalls > 0 &&
    updatedScore.legalBalls % BALLS_PER_OVER === 0
  ) {
    if (nonStriker) {
      const prevStriker = currentBatsman;
      currentBatsman = nonStriker;
      nonStriker = prevStriker;
    }
    const nextOverIndex = Math.floor(updatedScore.legalBalls / BALLS_PER_OVER);
    currentBowler = pickNextBowler(bowlingTeam, currentBowler, nextOverIndex);
  }

  // Evaluate whether THIS delivery just ended innings 1 (set target) or innings 2 (complete or mark cycle finished).
  let nextStatus = "live";
  let resultText = null;
  if (isInningsFinished(updatedScore, match, currentInnings, target)) {
    if (currentInnings === 1) {
      firstInningsScore = updatedScore.runs;
      target = firstInningsScore + 1;
    } else if (currentInnings >= maxInnings) {
      resultText = computeMatchResult({
        battingTeamName,
        bowlingTeamName,
        innings2Score: updatedScore,
        target,
      });
      if (isContinuous) {
        // Stay live so the final ball's snapshot displays the result, and the next tick begins Cycle N+1.
        nextStatus = "live";
        lastCompletedCycleResult = `Cycle ${cycleNumber}: ${resultText}`;
      } else {
        nextStatus = "completed";
      }
    }
  }

  // Persist recalculated score snapshot on Match document.
  const updatedMatch = await Match.findOneAndUpdate(
    { matchId },
    {
      $set: {
        status: nextStatus,
        continuousCycles: isContinuous,
        cycleNumber,
        lastCompletedCycleResult,
        currentInnings,
        firstInningsScore,
        target,
        result: resultText,
        score: updatedScore.runs,
        wickets: updatedScore.wickets,
        legalBalls: updatedScore.legalBalls,
        currentOver: updatedScore.over,
        currentRunRate: updatedScore.runRate,
        extras: updatedScore.extras,
        battingTeam: battingTeamName,
        bowlingTeam: bowlingTeamName,
        currentBatsman,
        nonStriker,
        currentBowler,
        lastSeq: persistedBall.seq,
      },
    },
    { returnDocument: "after" },
  ).lean();

  return {
    ball: formatBallDTO(persistedBall),
    match: formatMatchDTO(updatedMatch, updatedScore),
    ...(cycleStartedInfo ? { cycleStarted: cycleStartedInfo } : {}),
  };
}

function generateFreshMatchId() {
  const datePart = new Date().toISOString().slice(0, 10);
  const randPart = Math.random().toString(36).slice(2, 7);
  return `demo-${datePart}-${randPart}`;
}

/**
 * Safely creates a brand-new T20 match in a valid first-innings live state with
 * its own isolated SequenceCounter. Never overwrites or deletes existing matches.
 */
async function createFreshMatch({
  matchId,
  title = "India vs Australia",
  venue = "Melbourne Cricket Ground",
  format = "T20 Live Demo",
  maxOvers = MAX_OVERS_PER_INNINGS,
} = {}) {
  const resolvedId =
    typeof matchId === "string" && matchId.trim().length > 0
      ? matchId.trim()
      : generateFreshMatchId();

  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(resolvedId)) {
    const error = new Error(
      "matchId must be 1–64 characters containing only letters, numbers, hyphens, or underscores.",
    );
    error.statusCode = 400;
    error.code = "INVALID_MATCH_ID";
    throw error;
  }

  if (!Number.isInteger(maxOvers) || maxOvers < 1 || maxOvers > 50) {
    const error = new Error("maxOvers must be an integer between 1 and 50.");
    error.statusCode = 400;
    error.code = "INVALID_MAX_OVERS";
    throw error;
  }

  const existing = await Match.exists({ matchId: resolvedId });
  if (existing) {
    const error = new Error(
      `Match "${resolvedId}" already exists. Choose a unique matchId to preserve historical data.`,
    );
    error.statusCode = 409;
    error.code = "MATCH_EXISTS";
    throw error;
  }

  try {
    const created = await Match.create({
      ...DEMO_MATCH_TEMPLATE,
      matchId: resolvedId,
      title: String(title || "India vs Australia").trim().slice(0, 120),
      venue: String(venue || "Melbourne Cricket Ground").trim().slice(0, 120),
      format: String(format || "T20 Live Demo").trim().slice(0, 60),
      continuousCycles: false,
      cycleNumber: 1,
      lastCompletedCycleResult: null,
      maxInnings: MAX_INNINGS,
      maxOvers,
      currentInnings: 1,
      firstInningsScore: null,
      target: null,
      result: null,
      status: "live",
      score: 0,
      wickets: 0,
      legalBalls: 0,
      currentOver: "0.0",
      currentRunRate: 0,
      lastSeq: 0,
    });

    await syncSequenceFloor(resolvedId, 0);
    return formatMatchDTO(created.toObject(), await calculateCurrentScoreFromDB(resolvedId, 1));
  } catch (error) {
    if (error && error.code === 11000) {
      const conflict = new Error(`Match "${resolvedId}" already exists.`);
      conflict.statusCode = 409;
      conflict.code = "MATCH_EXISTS";
      throw conflict;
    }
    throw error;
  }
}

module.exports = {
  DEMO_MATCH_ID,
  DEMO_MATCH_TEMPLATE,
  MAX_INNINGS,
  MAX_OVERS_PER_INNINGS,
  WICKETS_PER_INNINGS,
  computeMatchResult,
  createBallWithNextSeq,
  createFreshMatch,
  ensureDemoMatch,
  formatBallDTO,
  formatMatchDTO,
  generateAndPersistNextBall,
  generateFreshMatchId,
  getBallsByMatch,
  getCycleQuery,
  getMatchWithScore,
  isInningsFinished,
  listMatchesWithScores,
};
