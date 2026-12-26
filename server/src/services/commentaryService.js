const Ball = require("../models/Ball");
const Commentary = require("../models/Commentary");
const Match = require("../models/Match");
const { createAIProviderClient } = require("./aiProvider");
const { getCycleQuery } = require("./matchService");
const { calculateInningsScore, describeBallOutcome } = require("./scoringService");
const websocketService = require("./websocketService");

const DEFAULT_MAX_CONCURRENCY = 1;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_MAX_QUEUE_SIZE = 200;
const DEFAULT_MAX_BACKLOG = 3;
const DEFAULT_MIN_INTERVAL_MS = 5000;
const DEFAULT_RETRY_DELAYS_MS = [5000, 15000, 30000];
const DEFAULT_JITTER_MS = 500;
const MAX_COMMENTARY_TEXT_LENGTH = 360;
const MAX_COMMENTARY_RETRY_WAIT_MS = 30000;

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
    cycleNumber: doc.cycleNumber ?? 1,
    seq: doc.seq,
    innings: doc.innings,
    over: doc.over,
    ball: doc.ball,
    text: doc.text || "",
    fallbackText: doc.fallbackText || "",
    isFallback: Boolean(doc.isFallback),
    credentialLabel: doc.credentialLabel ?? null,
    status: doc.status,
    errorCode: doc.errorCode ?? null,
    generatedAt: doc.generatedAt ?? null,
    createdAt: doc.createdAt,
  };
}

function buildBallCommentaryPrompt({ ball, match }) {
  const facts = {
    matchTitle: match?.title || `${ball.matchId}`,
    cycleNumber: ball.cycleNumber ?? match?.cycleNumber ?? 1,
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

function getBallCommentaryPriority(ball) {
  if (!ball) return 10;
  if (ball.wicket) return 100; // Highest: wickets
  if (Number(ball.runs) === 6) return 80; // Sixes
  if (Number(ball.runs) === 4) return 70; // Fours
  if (ball.legalDelivery && ball.ball === 6) return 60; // End-of-over milestone
  if (ball.extraType && ball.extraType !== "none") return 30;
  return 10;
}

/**
 * Clearly labelled deterministic rule-based fallback used ONLY when the AI provider
 * fails or is rate-limited. Never stored in `text` or presented as AI-generated prose.
 */
function buildRuleBasedFallbackCommentary({ ball, match }) {
  const outcome = ball?.summary || describeBallOutcome(ball || {});
  const team = match?.battingTeam ? `${match.battingTeam} ` : "";
  const scorePart =
    match && typeof match.score === "number" && typeof match.wickets === "number"
      ? ` — ${team}${match.score}/${match.wickets}${match.currentOver ? ` (${match.currentOver} ov)` : ""}`
      : "";
  const overPart =
    ball && Number.isInteger(ball.over) && Number.isInteger(ball.ball)
      ? `${ball.over}.${ball.ball}: `
      : "";
  return `[Rule-based] ${overPart}${outcome}${scorePart}.`.slice(0, 360);
}

function createCommentaryService({
  aiClient,
  geminiClient,
  eventPublisher = (matchId, payload) =>
    websocketService.publishEvent(matchId, payload),
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxQueueSize = DEFAULT_MAX_QUEUE_SIZE,
  maxBacklog = DEFAULT_MAX_BACKLOG,
  minIntervalMs,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  jitterMs = DEFAULT_JITTER_MS,
  random = Math.random,
  enableRuleBasedFallback = true,
  logger = console,
} = {}) {
  const activeClient =
    aiClient ||
    geminiClient ||
    createAIProviderClient({ moduleName: "commentary", tag: "Commentary", logger });
  const effectiveMinIntervalMs = minIntervalMs !== undefined ? minIntervalMs : DEFAULT_MIN_INTERVAL_MS;
  const queue = [];
  const trackedKeys = new Set(); // "${matchId}:${seq}"
  const finalizedKeys = new Set();
  const retryTimers = new Set();
  let activeCount = 0;
  let fallbackActiveCount = 0;
  let shuttingDown = false;
  let pumpScheduled = false;
  let paceTimer = null;
  let lastRequestStartedAt = 0;
  let lastLatencyMs = null;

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
      void saveFallback(job, "shutdown_cancelled");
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

  async function saveFallback(job, errorCode, suppliedContext = null) {
    fallbackActiveCount += 1;
    try {
      const context = suppliedContext || await resolveContext(job);
      if (!context) return;
      const { ball, match } = context;
      const fallbackText = enableRuleBasedFallback
        ? buildRuleBasedFallbackCommentary({ ball, match })
        : "";
      await Commentary.findOneAndUpdate(
        { matchId: ball.matchId, seq: ball.seq, status: { $ne: "completed" } },
        {
          $setOnInsert: {
            ballId: ball.id || ball._id,
            innings: ball.innings,
            over: ball.over,
            ball: ball.ball,
          },
          $set: {
            cycleNumber: ball.cycleNumber ?? match?.cycleNumber ?? 1,
            status: "failed",
            text: "",
            fallbackText,
            isFallback: Boolean(fallbackText),
            credentialLabel: null,
            errorCode,
          },
        },
        { upsert: true, returnDocument: "after" },
      );
      eventPublisher(ball.matchId, {
        type: "commentary",
        matchId: ball.matchId,
        cycleNumber: ball.cycleNumber ?? match?.cycleNumber ?? 1,
        seq: ball.seq,
        innings: ball.innings,
        over: ball.over,
        ball: ball.ball,
        text: "",
        fallbackText,
        isFallback: Boolean(fallbackText),
        status: "failed",
        errorCode,
        generatedAt: null,
      });
    } catch (error) {
      if (error?.code !== 11000) {
        logger.error(`[Commentary:${job.matchId}#${job.seq}] Fallback failed: ${error?.name || "Error"}`);
      }
    } finally {
      trackedKeys.delete(job.key);
      finalizedKeys.add(job.key);
      fallbackActiveCount -= 1;
    }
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
        const cycleNumber = ball.cycleNumber ?? dbMatch.cycleNumber ?? 1;
        const score = calculateInningsScore(
          await Ball.find({
            matchId: job.matchId,
            innings: ball.innings,
            ...getCycleQuery(cycleNumber),
            seq: { $lte: ball.seq },
          })
            .select("innings seq runs extras extraType wicket legalDelivery totalRuns")
            .lean(),
          ball.innings,
        );
        match = {
          title: dbMatch.title,
          cycleNumber,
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

    const priority = job.priority ?? getBallCommentaryPriority(ball);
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
          $set: {
            status: "processing",
            cycleNumber: ball.cycleNumber ?? match?.cycleNumber ?? 1,
            priority,
          },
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
    const aiResult = await activeClient.generateText({
      prompt,
      dedupeKey: `commentary:${ball.matchId}:${ball.seq}`,
      systemInstruction: COMMENTARY_SYSTEM_INSTRUCTION,
      temperature: 0.4,
      maxOutputTokens: 120,
    });
    if (typeof aiResult.latencyMs === "number") {
      lastLatencyMs = aiResult.latencyMs;
    }

    const cleanedText = aiResult.ok ? cleanCommentaryText(aiResult.text) : "";

    if (aiResult.ok && cleanedText.length > 0) {
      const generatedAt = new Date();
      const updated = await Commentary.findOneAndUpdate(
        { _id: doc._id },
        {
          $set: {
            text: cleanedText,
            credentialLabel: aiResult.credentialLabel || "Commentary Primary",
            status: "completed",
            errorCode: null,
            generatedAt,
          },
        },
        { returnDocument: "after" },
      ).lean();

      trackedKeys.delete(job.key);
      finalizedKeys.add(job.key);

      eventPublisher(ball.matchId, {
        type: "commentary",
        matchId: ball.matchId,
        cycleNumber: ball.cycleNumber ?? 1,
        seq: ball.seq,
        innings: ball.innings,
        over: ball.over,
        ball: ball.ball,
        text: updated.text,
        credentialLabel: updated.credentialLabel ?? null,
        status: "completed",
        generatedAt: generatedAt.toISOString(),
      });
      return;
    }

    const errorCode = aiResult.ok ? "empty_response" : aiResult.errorCode || "ai_error";
    const retryable = aiResult.ok ? true : Boolean(aiResult.retryable);
    const retryAfterMs = aiResult.ok ? null : aiResult.retryAfterMs ?? null;

    const retryWaitIsShort = !retryAfterMs || retryAfterMs <= MAX_COMMENTARY_RETRY_WAIT_MS;
    if (retryable && retryWaitIsShort && currentAttempt < maxAttempts && !shuttingDown) {
      await Commentary.updateOne(
        { _id: doc._id, status: { $ne: "completed" } },
        { $set: { status: "pending", errorCode } },
      );
      scheduleRetry(job, currentAttempt, retryAfterMs);
      return;
    }

    await saveFallback(job, errorCode, context);
  }

  function pump() {
    while (activeCount < maxConcurrency && queue.length > 0 && !shuttingDown) {
      // Respect minimum pacing between requests (e.g. for remote RPM quotas).
      if (effectiveMinIntervalMs > 0 && lastRequestStartedAt > 0) {
        const elapsed = Date.now() - lastRequestStartedAt;
        if (elapsed < effectiveMinIntervalMs) {
          schedulePump(effectiveMinIntervalMs - elapsed);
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
          // Never leave the Commentary record stranded in "processing" on unexpected errors.
          void saveFallback(job, "worker_error");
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
      if (finalizedKeys.has(key)) {
        return { queued: false, reason: "duplicate" };
      }

      const priority = getBallCommentaryPriority(ball);
      trackedKeys.add(key);
      const job = {
        key,
        matchId: ball.matchId,
        seq: ball.seq,
        priority,
        enqueuedAt: Date.now(),
        ball: { ...ball },
        match: match ? { ...match } : null,
      };
      if (
        typeof activeClient.getCommentaryQuotaStatus === "function" &&
        activeClient.getCommentaryQuotaStatus().bothExhausted
      ) {
        void saveFallback(job, "daily_quota_exhausted");
        return { queued: true, fallback: true, reason: "both_credentials_exhausted" };
      }
      if (
        typeof activeClient.getCooldownRemainingMs === "function" &&
        activeClient.getCooldownRemainingMs() > MAX_COMMENTARY_RETRY_WAIT_MS
      ) {
        void saveFallback(job, "rate_limited");
        return { queued: true, fallback: true, reason: "cooldown_fallback" };
      }
      if (queue.length >= Math.min(maxBacklog, maxQueueSize)) {
        void saveFallback(job, "backlog");
        return { queued: true, fallback: true, reason: "backlog_fallback" };
      }
      queue.push(job);
      // Prioritize wickets, sixes, fours, and end-of-over deliveries ahead of routine dots/singles.
      queue.sort((a, b) => {
        if ((b.priority || 0) !== (a.priority || 0)) {
          return (b.priority || 0) - (a.priority || 0);
        }
        return (a.enqueuedAt || 0) - (b.enqueuedAt || 0);
      });
      schedulePump();
      return { queued: true, priority };
    } catch (error) {
      logger.error(`[Commentary] Enqueue error: ${error?.name || "Error"}`);
      return { queued: false, reason: "error" };
    }
  }

  async function waitForIdle(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (
      (activeCount > 0 ||
        fallbackActiveCount > 0 ||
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
    while ((activeCount > 0 || fallbackActiveCount > 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    trackedKeys.clear();
    finalizedKeys.clear();
  }

  function getStats() {
    return {
      activeCount: activeCount + fallbackActiveCount,
      queuedCount: queue.length,
      trackedCount: trackedKeys.size,
      retryScheduledCount: retryTimers.size,
      lastLatencyMs,
      dailyRequestBudget: activeClient.getMetrics?.().dailyRequestBudget ?? null,
      dailyRequestsUsed: activeClient.getMetrics?.().dailyRequestsUsed ?? null,
      dailyRequestsRemaining: activeClient.getMetrics?.().dailyRequestsRemaining ?? null,
      commentaryQuota: activeClient.getCommentaryQuotaStatus?.() ?? null,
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

async function getCommentaryStatsByMatch(matchId) {
  const rows = await Commentary.aggregate([
    { $match: { matchId } },
    {
      $group: {
        _id: {
          status: "$status",
          isFallback: { $eq: ["$isFallback", true] },
          credentialLabel: "$credentialLabel",
        },
        count: { $sum: 1 },
      },
    },
  ]);

  let completedCount = 0;
  let primaryCount = 0;
  let fallbackCount = 0;
  let ruleBasedCount = 0;

  for (const row of rows) {
    const c = row.count || 0;
    if (row._id.status === "completed" && !row._id.isFallback) {
      completedCount += c;
      if (row._id.credentialLabel === "Commentary Fallback") {
        fallbackCount += c;
      } else {
        primaryCount += c;
      }
    } else if (row._id.isFallback) {
      ruleBasedCount += c;
    }
  }

  return {
    completedCount,
    primaryCount,
    fallbackCount,
    ruleBasedCount,
  };
}

const defaultCommentaryService = createCommentaryService();

module.exports = defaultCommentaryService;
module.exports.MAX_COMMENTARY_TEXT_LENGTH = MAX_COMMENTARY_TEXT_LENGTH;
module.exports.buildBallCommentaryPrompt = buildBallCommentaryPrompt;
module.exports.buildRuleBasedFallbackCommentary = buildRuleBasedFallbackCommentary;
module.exports.calculateRetryDelayMs = calculateRetryDelayMs;
module.exports.createCommentaryService = createCommentaryService;
module.exports.formatCommentaryDTO = formatCommentaryDTO;
module.exports.getBallCommentaryPriority = getBallCommentaryPriority;
module.exports.getCommentaryByMatch = getCommentaryByMatch;
module.exports.getCommentaryStatsByMatch = getCommentaryStatsByMatch;
