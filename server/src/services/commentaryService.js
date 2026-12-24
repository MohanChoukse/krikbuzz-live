const Ball = require("../models/Ball");
const Commentary = require("../models/Commentary");
const Match = require("../models/Match");
const { createGeminiClient } = require("./geminiClient");
const { calculateInningsScore, describeBallOutcome } = require("./scoringService");
const websocketService = require("./websocketService");

const DEFAULT_MAX_CONCURRENCY = 1;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_QUEUE_SIZE = 200;
const DEFAULT_MIN_INTERVAL_MS = 5000;
const DEFAULT_RETRY_DELAYS_MS = [5000, 15000, 30000];
const DEFAULT_JITTER_MS = 500;
const MAX_COMMENTARY_TEXT_LENGTH = 360;

function calculateRetryDelayMs({
  attemptNumber,
  retryAfterMs = null,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  jitterMs = DEFAULT_JITTER_MS,
  random = Math.random,
}) {
  const baseDelay =
    typeof retryAfterMs === "number" && retryAfterMs > 0
      ? retryAfterMs
      : (retryDelaysMs[
          Math.min(retryDelaysMs.length - 1, Math.max(0, attemptNumber - 1))
        ] ?? 5000);
  const jitter = Math.floor(Math.max(0, random()) * Math.max(0, jitterMs));
  return baseDelay + jitter;
}

const COMMENTARY_SYSTEM_INSTRUCTION = [
  "You are a concise, lively cricket commentator writing live ball-by-ball commentary.",
  "Use ONLY the verified JSON ball and match facts provided by the user.",
  "NEVER invent player names, runs, wickets, overs, match situations, records, or statistics.",
  "If a player name is missing, use generic cricket phrasing (e.g. 'the batter', 'the bowler').",
  "Write 1 short sentence (max 30 words), plain text only, no markdown or quotation marks.",
].join(" ");

function formatCommentaryDTO(doc) {
  return {
    id: doc._id ? doc._id.toString() : undefined,
    matchId: doc.matchId,
    ballId: doc.ballId ? doc.ballId.toString() : undefined,
    seq: doc.seq,
    innings: doc.innings,
    over: doc.over,
    ball: doc.ball,
    text: doc.text || "",
    status: doc.status,
    errorCode: doc.errorCode ?? null,
    generatedAt: doc.generatedAt ?? null,
    createdAt: doc.createdAt,
  };
}

function buildBallCommentaryPrompt({ ball, match }) {
  const facts = {
    matchTitle: match?.title || `${ball.matchId}`,
    battingTeam: match?.battingTeam || null,
    bowlingTeam: match?.bowlingTeam || null,
    innings: ball.innings,
    overBall: `${ball.over}.${ball.ball}`,
    batter: ball.batter || null,
    bowler: ball.bowler || null,
    outcomeSummary: ball.summary || describeBallOutcome(ball),
    batRuns: ball.runs,
    extras: ball.extras,
    extraType: ball.extraType,
    totalRunsOnBall: ball.totalRuns,
    wicket: Boolean(ball.wicket),
    wicketType: ball.wicket ? ball.wicketType || null : null,
    legalDelivery: Boolean(ball.legalDelivery),
    scoreAfterBall:
      match && typeof match.score === "number" && typeof match.wickets === "number"
        ? `${match.score}/${match.wickets}`
        : null,
    oversAfterBall: match?.currentOver || null,
    target: ball.innings === 2 && match?.target ? match.target : null,
  };

  return `Write brief cricket commentary strictly from these verified facts:\n${JSON.stringify(facts)}`;
}

function cleanCommentaryText(rawText) {
  if (typeof rawText !== "string") {
    return "";
  }
  return rawText
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/[*_#]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_COMMENTARY_TEXT_LENGTH);
}

function createCommentaryService({
  geminiClient = createGeminiClient({ tag: "Commentary" }),
  eventPublisher = (matchId, payload) =>
    websocketService.publishEvent(matchId, payload),
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxQueueSize = DEFAULT_MAX_QUEUE_SIZE,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  jitterMs = DEFAULT_JITTER_MS,
  random = Math.random,
  logger = console,
} = {}) {
  const queue = [];
  const trackedKeys = new Set(); // "${matchId}:${seq}"
  const retryTimers = new Set();
  let activeCount = 0;
  let shuttingDown = false;
  let pumpScheduled = false;
  let paceTimer = null;
  let lastRequestStartedAt = 0;

  function getJobKey(matchId, seq) {
    return `${matchId}:${seq}`;
  }

  function schedulePump(delayMs = 0) {
    if (pumpScheduled || shuttingDown) {
      return;
    }
    pumpScheduled = true;
    if (delayMs > 0) {
      paceTimer = setTimeout(() => {
        paceTimer = null;
        pumpScheduled = false;
        pump();
      }, delayMs);
      if (typeof paceTimer.unref === "function") {
        paceTimer.unref();
      }
      return;
    }
    setImmediate(() => {
      pumpScheduled = false;
      pump();
    });
  }

  function scheduleRetry(job, attemptNumber, retryAfterMs = null) {
    if (shuttingDown) {
      trackedKeys.delete(job.key);
      return;
    }
    const delay = calculateRetryDelayMs({
      attemptNumber,
      retryAfterMs,
      retryDelaysMs,
      jitterMs,
      random,
    });

    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      if (shuttingDown) {
        trackedKeys.delete(job.key);
        return;
      }
      queue.push(job);
      schedulePump();
    }, delay);

    if (typeof timer.unref === "function") {
      timer.unref();
    }
    retryTimers.add(timer);
  }

  async function resolveContext(job) {
    let ball = job.ball;
    let match = job.match;

    if (!ball || !ball.id) {
      const dbBall = await Ball.findOne({
        matchId: job.matchId,
        seq: job.seq,
      }).lean();
      if (!dbBall) {
        return null;
      }
      ball = {
        ...dbBall,
        id: dbBall._id.toString(),
        summary: describeBallOutcome(dbBall),
      };
    }

    if (!match) {
      const dbMatch = await Match.findOne({ matchId: job.matchId }).lean();
      if (dbMatch) {
        const score = calculateInningsScore(
          await Ball.find({ matchId: job.matchId, innings: ball.innings, seq: { $lte: ball.seq } })
            .select("innings seq runs extras extraType wicket legalDelivery totalRuns")
            .lean(),
          ball.innings,
        );
        match = {
          title: dbMatch.title,
          battingTeam: dbMatch.battingTeam,
          bowlingTeam: dbMatch.bowlingTeam,
          score: score.runs,
          wickets: score.wickets,
          currentOver: score.over,
          target: dbMatch.target ?? null,
        };
      }
    }

    return { ball, match };
  }

  async function processJob(job) {
    const context = await resolveContext(job);
    if (!context) {
      trackedKeys.delete(job.key);
      return;
    }

    const { ball, match } = context;

    // Atomically claim/create the single commentary doc per (matchId, seq).
    let doc;
    try {
      doc = await Commentary.findOneAndUpdate(
        { matchId: ball.matchId, seq: ball.seq, status: { $ne: "completed" } },
        {
          $setOnInsert: {
            matchId: ball.matchId,
            ballId: ball.id || ball._id,
            seq: ball.seq,
            innings: ball.innings,
            over: ball.over,
            ball: ball.ball,
          },
          $set: { status: "processing" },
          $inc: { attempts: 1 },
        },
        { upsert: true, returnDocument: "after" },
      );
    } catch (error) {
      if (error && error.code === 11000) {
        // Already exists and completed (or concurrently claimed).
        trackedKeys.delete(job.key);
        return;
      }
      throw error;
    }

    if (!doc || doc.status === "completed") {
      trackedKeys.delete(job.key);
      return;
    }

    const currentAttempt = doc.attempts || 1;
    const prompt = buildBallCommentaryPrompt({ ball, match });
    const aiResult = await geminiClient.generateText({
      prompt,
      systemInstruction: COMMENTARY_SYSTEM_INSTRUCTION,
      temperature: 0.4,
      maxOutputTokens: 120,
    });

    const cleanedText = aiResult.ok ? cleanCommentaryText(aiResult.text) : "";

    if (aiResult.ok && cleanedText.length > 0) {
      const generatedAt = new Date();
      const updated = await Commentary.findOneAndUpdate(
        { _id: doc._id },
        {
          $set: {
            text: cleanedText,
            status: "completed",
            errorCode: null,
            generatedAt,
          },
        },
        { returnDocument: "after" },
      ).lean();

      trackedKeys.delete(job.key);

      eventPublisher(ball.matchId, {
        type: "commentary",
        matchId: ball.matchId,
        seq: ball.seq,
        innings: ball.innings,
        over: ball.over,
        ball: ball.ball,
        text: updated.text,
        status: "completed",
        generatedAt: generatedAt.toISOString(),
      });
      return;
    }

    const errorCode = aiResult.ok ? "empty_response" : aiResult.errorCode || "ai_error";
    const retryable = aiResult.ok ? true : Boolean(aiResult.retryable);
    const retryAfterMs = aiResult.ok ? null : aiResult.retryAfterMs ?? null;

    if (retryable && currentAttempt < maxAttempts && !shuttingDown) {
      await Commentary.updateOne(
        { _id: doc._id, status: { $ne: "completed" } },
        { $set: { status: "pending", errorCode } },
      );
      scheduleRetry(job, currentAttempt, retryAfterMs);
      return;
    }

    await Commentary.updateOne(
      { _id: doc._id, status: { $ne: "completed" } },
      { $set: { status: "failed", errorCode } },
    );
    trackedKeys.delete(job.key);

    eventPublisher(ball.matchId, {
      type: "commentary",
      matchId: ball.matchId,
      seq: ball.seq,
      innings: ball.innings,
      over: ball.over,
      ball: ball.ball,
      text: "",
      status: "failed",
      errorCode,
      generatedAt: null,
    });
  }

  function pump() {
    while (activeCount < maxConcurrency && queue.length > 0 && !shuttingDown) {
      // Respect minimum pacing between requests to stay under RPM quotas.
      if (minIntervalMs > 0 && lastRequestStartedAt > 0) {
        const elapsed = Date.now() - lastRequestStartedAt;
        if (elapsed < minIntervalMs) {
          schedulePump(minIntervalMs - elapsed);
          return;
        }
      }

      const job = queue.shift();
      lastRequestStartedAt = Date.now();
      activeCount += 1;
      void processJob(job)
        .catch((error) => {
          logger.error(
            `[Commentary:${job.matchId}#${job.seq}] Worker error: ${error?.name || "Error"}`,
          );
          trackedKeys.delete(job.key);
        })
        .finally(() => {
          activeCount -= 1;
          schedulePump();
        });
    }
  }

  /**
   * Non-blocking enqueue called AFTER a ball is persisted and broadcast.
   * Never awaits Gemini and never throws into the simulator loop.
   */
  function enqueueBall({ ball, match }) {
    try {
      if (shuttingDown || !ball || !ball.matchId || !Number.isInteger(ball.seq)) {
        return { queued: false, reason: "invalid_or_shutting_down" };
      }

      const key = getJobKey(ball.matchId, ball.seq);
      if (trackedKeys.has(key)) {
        return { queued: false, reason: "duplicate" };
      }

      if (queue.length >= maxQueueSize) {
        logger.error(
          `[Commentary:${ball.matchId}#${ball.seq}] Queue full (${maxQueueSize}); skipping job.`,
        );
        return { queued: false, reason: "queue_full" };
      }

      trackedKeys.add(key);
      queue.push({
        key,
        matchId: ball.matchId,
        seq: ball.seq,
        ball: { ...ball },
        match: match ? { ...match } : null,
      });
      schedulePump();
      return { queued: true };
    } catch (error) {
      logger.error(`[Commentary] Enqueue error: ${error?.name || "Error"}`);
      return { queued: false, reason: "error" };
    }
  }

  async function waitForIdle(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (
      (activeCount > 0 ||
        queue.length > 0 ||
        retryTimers.size > 0 ||
        paceTimer !== null) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function shutdown(timeoutMs = 3000) {
    shuttingDown = true;
    if (paceTimer) {
      clearTimeout(paceTimer);
      paceTimer = null;
    }
    for (const timer of retryTimers) {
      clearTimeout(timer);
    }
    retryTimers.clear();
    queue.length = 0;

    const deadline = Date.now() + timeoutMs;
    while (activeCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    trackedKeys.clear();
  }

  function getStats() {
    return {
      activeCount,
      queuedCount: queue.length,
      trackedCount: trackedKeys.size,
      retryScheduledCount: retryTimers.size,
      shuttingDown,
    };
  }

  return {
    enqueueBall,
    getStats,
    shutdown,
    waitForIdle,
  };
}

async function getCommentaryByMatch(
  matchId,
  { sinceSeq = 0, limit = 50, order = "desc" } = {},
) {
  const sortDirection = order === "asc" ? 1 : -1;
  const rows = await Commentary.find({
    matchId,
    seq: { $gt: sinceSeq },
  })
    .sort({ seq: sortDirection })
    .limit(limit)
    .lean();

  return rows.map(formatCommentaryDTO);
}

const defaultCommentaryService = createCommentaryService();

module.exports = defaultCommentaryService;
module.exports.MAX_COMMENTARY_TEXT_LENGTH = MAX_COMMENTARY_TEXT_LENGTH;
module.exports.buildBallCommentaryPrompt = buildBallCommentaryPrompt;
module.exports.calculateRetryDelayMs = calculateRetryDelayMs;
module.exports.createCommentaryService = createCommentaryService;
module.exports.formatCommentaryDTO = formatCommentaryDTO;
module.exports.getCommentaryByMatch = getCommentaryByMatch;
