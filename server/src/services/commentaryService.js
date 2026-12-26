const crypto = require("node:crypto");
const Ball = require("../models/Ball");
const Commentary = require("../models/Commentary");
const CommentaryBackfillState = require("../models/CommentaryBackfillState");
const Match = require("../models/Match");
const { calculateInningsScore, describeBallOutcome } = require("./scoringService");
const commentaryProviderRouter = require("./commentaryProviderRouter");
const websocketService = require("./websocketService");

const DEFAULT_MAX_CONCURRENCY = 1;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_MIN_INTERVAL_MS = 5000;
const DEFAULT_RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
const DEFAULT_JITTER_MS = 500;
const DEFAULT_PROCESSING_LEASE_MS = 60000;
const DEFAULT_UNAVAILABLE_RETRY_MS = 300000;
const DEFAULT_BACKFILL_BATCH_SIZE = 20;
const MAX_BACKFILL_BATCH_SIZE = 50;
const MAX_BACKFILL_BALLS = 1000;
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
    cycleNumber: doc.cycleNumber ?? 1,
    seq: doc.seq,
    innings: doc.innings,
    over: doc.over,
    ball: doc.ball,
    text: doc.text || "",
    fallbackText: doc.fallbackText || "",
    isFallback: Boolean(doc.isFallback),
    source: doc.source ?? null,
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
    matchId: ball.matchId,
    seq: ball.seq,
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
  if (ball.wicket) return 100;
  if (Number(ball.runs) === 6) return 80;
  if (Number(ball.runs) === 4) return 70;
  if (ball.legalDelivery && ball.ball === 6) return 60;
  if (ball.extraType && ball.extraType !== "none") return 30;
  return 10;
}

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
  return `[Rule-based] ${overPart}${outcome}${scorePart}.`.slice(0, MAX_COMMENTARY_TEXT_LENGTH);
}

function getBallKey(ball) {
  return {
    matchId: ball.matchId,
    cycleNumber: ball.cycleNumber ?? 1,
    innings: ball.innings,
    seq: ball.seq,
  };
}

function createCommentaryService({
  aiClient,
  geminiClient,
  providerRouter = commentaryProviderRouter,
  eventPublisher = (matchId, payload) =>
    websocketService.publishEvent(matchId, payload),
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  jitterMs = DEFAULT_JITTER_MS,
  random = Math.random,
  processingLeaseMs = DEFAULT_PROCESSING_LEASE_MS,
  unavailableRetryMs = DEFAULT_UNAVAILABLE_RETRY_MS,
  pollIntervalMs = 2000,
  backfillPollIntervalMs = 1500,
  enableRuleBasedFallback = true,
  matchIdScope = null,
  logger = console,
} = {}) {
  const activeClient = aiClient || geminiClient || providerRouter;
  let started = false;
  let shuttingDown = false;
  let pumpScheduled = false;
  let pumping = false;
  let backfillScheduled = false;
  let backfilling = false;
  let activeCount = 0;
  let lastRequestStartedAt = 0;
  let lastLatencyMs = null;
  let pumpTimer = null;
  let pumpScheduledAt = null;
  let backfillTimer = null;
  let backfillScheduledAt = null;

  function logError(scope, error) {
    logger.error(`${scope}: ${error?.name || "Error"}`);
  }

  function safePublish(matchId, payload) {
    try {
      eventPublisher(matchId, payload);
    } catch (error) {
      logError(`[Commentary:${matchId}#${payload.seq}] Broadcast failed`, error);
    }
  }

  function clearLeaseUpdate() {
    return {
      $unset: {
        processingStartedAt: 1,
        processingLeaseUntil: 1,
        processingToken: 1,
      },
    };
  }

  async function ensurePersistentBall(ball) {
    if (!ball || !ball.matchId || !Number.isInteger(ball.seq)) {
      throw new TypeError("A persisted ball with matchId and integer seq is required.");
    }
    if (ball._id || ball.id) return ball;
    const storedBall = await Ball.findOne({
      matchId: ball.matchId,
      seq: ball.seq,
    }).lean();
    if (!storedBall) {
      throw new Error(`Persisted ball ${ball.matchId}#${ball.seq} was not found.`);
    }
    return storedBall;
  }

  async function ensureJobForBall(ballInput, { isBackfill = false } = {}) {
    const ball = await ensurePersistentBall(ballInput);
    const key = getBallKey(ball);
    const priority = getBallCommentaryPriority(ball) + (isBackfill ? 0 : 1000);
    const insertFields = {
      ...key,
      ballId: ball._id || ball.id,
      over: ball.over,
      ball: ball.ball,
      isBackfill,
      priority,
      status: "pending",
      retryCount: 0,
      attempts: 0,
      nextRetryAt: null,
      text: "",
      fallbackText: "",
      isFallback: false,
    };
    try {
      const result = await Commentary.updateOne(
        key,
        { $setOnInsert: insertFields },
        { upsert: true, setDefaultsOnInsert: true, runValidators: true },
      );
      return {
        created: Boolean(result.upsertedCount),
        commentary: await Commentary.findOne(key).lean(),
      };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      return {
        created: false,
        commentary: await Commentary.findOne(key).lean(),
      };
    }
  }

  async function enqueueBall({ ball, match } = {}) {
    if (shuttingDown) return { queued: false, reason: "shutting_down" };
    try {
      const result = await ensureJobForBall(ball);
      if (started && result.commentary?.status === "pending") schedulePump(0);
      return {
        queued: true,
        created: result.created,
        duplicate: !result.created,
        priority: result.commentary?.priority ?? getBallCommentaryPriority(ball),
      };
    } catch (error) {
      logError(`[Commentary:${ball?.matchId || "unknown"}#${ball?.seq || "?"}] Enqueue failed`, error);
      throw error;
    }
  }

  async function recoverExpiredProcessingJobs() {
    const now = new Date();
    const expiredFilter = {
      status: "processing",
      ...(matchIdScope ? { matchId: matchIdScope } : {}),
      $or: [
        { processingLeaseUntil: { $lte: now } },
        { processingLeaseUntil: null },
        { processingLeaseUntil: { $exists: false } },
      ],
    };
    const recoveryUpdate = {
      $set: {
        status: "pending",
        nextRetryAt: now,
        lastError: "processing_lease_expired",
        errorCode: "processing_lease_expired",
      },
      $unset: {
        processingStartedAt: 1,
        processingLeaseUntil: 1,
        processingToken: 1,
      },
    };
    const [attempted, unattempted] = await Promise.all([
      Commentary.updateMany(
        { ...expiredFilter, attempts: { $gt: 0 } },
        { ...recoveryUpdate, $inc: { attempts: -1 } },
      ),
      Commentary.updateMany(
        {
          ...expiredFilter,
          $and: [
            {
              $or: [
                { attempts: { $lte: 0 } },
                { attempts: { $exists: false } },
              ],
            },
          ],
        },
        recoveryUpdate,
      ),
    ]);
    return (attempted.modifiedCount || 0) + (unattempted.modifiedCount || 0);
  }

  async function claimNextJob() {
    const now = new Date();
    const filter = {
      status: "pending",
      attempts: { $lt: maxAttempts },
      $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
      ...(matchIdScope ? { matchId: matchIdScope } : {}),
    };
    return Commentary.findOneAndUpdate(
      filter,
      {
        $set: {
          status: "processing",
          processingStartedAt: now,
          processingLeaseUntil: new Date(now.getTime() + processingLeaseMs),
          processingToken: crypto.randomUUID(),
        },
        $inc: { attempts: 1 },
      },
      {
        returnDocument: "after",
        sort: { isBackfill: 1, priority: -1, createdAt: 1 },
        runValidators: true,
      },
    )
      .select("+processingToken")
      .lean();
  }

  async function resolveContext(job) {
    const ball = await Ball.findOne({
      matchId: job.matchId,
      cycleNumber: job.cycleNumber ?? 1,
      innings: job.innings,
      seq: job.seq,
    }).lean();
    if (!ball) return null;

    const dbMatch = await Match.findOne({ matchId: job.matchId }).lean();
    const cycleNumber = ball.cycleNumber ?? 1;
    const inningsBalls = await Ball.find({
      matchId: job.matchId,
      cycleNumber,
      innings: ball.innings,
      seq: { $lte: ball.seq },
    })
      .select("innings seq runs extras extraType wicket legalDelivery totalRuns")
      .sort({ seq: 1 })
      .lean();
    const score = calculateInningsScore(inningsBalls, ball.innings);
    const match = dbMatch
      ? {
          title: dbMatch.title,
          cycleNumber,
          battingTeam: dbMatch.battingTeam,
          bowlingTeam: dbMatch.bowlingTeam,
          score: score.runs,
          wickets: score.wickets,
          currentOver: score.over,
          target: dbMatch.target ?? null,
        }
      : {
          cycleNumber,
          score: score.runs,
          wickets: score.wickets,
          currentOver: score.over,
        };
    return {
      ball: { ...ball, id: ball._id.toString(), summary: describeBallOutcome(ball) },
      match,
    };
  }

  async function renewLease(job) {
    const nextLease = new Date(Date.now() + processingLeaseMs);
    const result = await Commentary.updateOne(
      { _id: job._id, status: "processing", processingToken: job.processingToken },
      { $set: { processingLeaseUntil: nextLease } },
    );
    return result.matchedCount === 1;
  }

  async function getProviderCooldownDelay() {
    try {
      const metrics = activeClient.getPublicMetrics?.();
      const providers = metrics?.providers || [];
      return providers.reduce(
        (largest, provider) =>
          Math.max(largest, Number(provider.cooldownRemainingMs) || 0),
        0,
      );
    } catch (error) {
      logError("[Commentary] Provider cooldown lookup failed", error);
      return 0;
    }
  }

  async function saveFailure(job, errorCode, {
    retryable = true,
    retryAfterMs = null,
    attempts = [],
    fallbackText = "",
  } = {}) {
    const allProvidersSkipped =
      attempts.length > 0 && attempts.every((attempt) => attempt.skipped);
    const cooldownMs = Math.max(
      Number(retryAfterMs) || 0,
      await getProviderCooldownDelay(),
    );
    const waitingForProvider =
      allProvidersSkipped ||
      cooldownMs > 0 ||
      ["all_providers_unavailable", "daily_quota_exhausted", "rate_limited"].includes(
        errorCode,
      );
    const shouldRetry =
      waitingForProvider ||
      (retryable && job.attempts < maxAttempts);
    const nextRetryAt = shouldRetry
      ? new Date(
          Date.now() +
            calculateRetryDelayMs({
              attemptNumber: job.attempts,
              retryAfterMs:
                waitingForProvider && cooldownMs === 0
                  ? unavailableRetryMs
                  : cooldownMs || retryAfterMs,
              retryDelaysMs,
              jitterMs,
              random,
            }),
        )
      : null;
    const source = fallbackText ? "rule_based" : null;
    const update = {
      $set: {
        status: shouldRetry ? "pending" : "failed",
        text: "",
        fallbackText,
        isFallback: Boolean(fallbackText),
        credentialLabel: null,
        errorCode,
        lastError: errorCode,
        nextRetryAt,
      },
      ...clearLeaseUpdate(),
    };
    if (source) update.$set.source = source;
    else update.$unset.source = 1;
    if (allProvidersSkipped) update.$inc = { attempts: -1 };
    else if (job.attempts > 1) update.$inc = { retryCount: 1 };
    const saved = await Commentary.findOneAndUpdate(
      {
        _id: job._id,
        status: "processing",
        processingToken: job.processingToken,
      },
      update,
      { returnDocument: "after" },
    ).lean();

    if (!saved) return false;
    safePublish(job.matchId, {
      type: "commentary",
      matchId: job.matchId,
      cycleNumber: job.cycleNumber,
      seq: job.seq,
      innings: job.innings,
      over: job.over,
      ball: job.ball,
      text: "",
      fallbackText,
      isFallback: Boolean(fallbackText),
      source,
      status: saved.status,
      errorCode,
      generatedAt: null,
    });
    return true;
  }

  async function processClaimedJob(job) {
    let leaseTimer = null;
    let renewingLease = false;
    try {
      leaseTimer = setInterval(async () => {
        if (renewingLease) return;
        renewingLease = true;
        try {
          const renewed = await renewLease(job);
          if (!renewed && leaseTimer) clearInterval(leaseTimer);
        } catch (error) {
          logError(`[Commentary:${job.matchId}#${job.seq}] Lease renewal failed`, error);
        } finally {
          renewingLease = false;
        }
      }, Math.max(25, Math.floor(processingLeaseMs / 3)));
      if (typeof leaseTimer.unref === "function") leaseTimer.unref();

      const context = await resolveContext(job);
      if (!context) {
        await saveFailure(job, "ball_not_found", { retryable: false });
        return;
      }

      const startedAt = Date.now();
      let aiResult;
      try {
        aiResult = await activeClient.generateText({
          systemInstruction: COMMENTARY_SYSTEM_INSTRUCTION,
          prompt: buildBallCommentaryPrompt(context),
          temperature: 0.3,
          maxOutputTokens: 120,
          jsonMode: false,
          dedupeKey: `commentary:${job.matchId}:${job.cycleNumber}:${job.innings}:${job.seq}`,
        });
      } catch (error) {
        logError(`[Commentary:${job.matchId}#${job.seq}] Provider request failed`, error);
        aiResult = {
          ok: false,
          errorCode: "network_error",
          retryable: true,
          attempts: [],
        };
      }
      lastLatencyMs =
        typeof aiResult?.latencyMs === "number"
          ? aiResult.latencyMs
          : Date.now() - startedAt;

      const text = aiResult?.ok ? cleanCommentaryText(aiResult.text) : "";
      if (!text) {
        const code = aiResult?.ok
          ? "empty_response"
          : aiResult?.errorCode || "ai_error";
        const fallbackText = enableRuleBasedFallback
          ? buildRuleBasedFallbackCommentary(context)
          : "";
        await saveFailure(job, code, {
          retryable: aiResult?.ok ? true : Boolean(aiResult?.retryable),
          retryAfterMs: aiResult?.retryAfterMs,
          attempts: aiResult?.attempts || [],
          fallbackText,
        });
        return;
      }

      const provider = aiResult.provider || "gemini";
      const isProviderFallback =
        provider !== "gemini" ||
        aiResult.credentialLabel === "Commentary Fallback";
      const source = isProviderFallback
        ? "fallback_provider_ai"
        : "primary_ai";
      const credentialLabel =
        aiResult.credentialLabel ||
        (source === "primary_ai"
          ? "Commentary Primary"
          : "Commentary Fallback");
      const generatedAt = new Date();
      const successUpdate = {
        $set: {
          text,
          fallbackText: "",
          isFallback: false,
          source,
          credentialLabel,
          status: "completed",
          errorCode: null,
          lastError: null,
          nextRetryAt: null,
          generatedAt,
          completedAt: generatedAt,
        },
        ...clearLeaseUpdate(),
      };
      if (job.attempts > 1) successUpdate.$inc = { retryCount: 1 };
      const saved = await Commentary.findOneAndUpdate(
        {
          _id: job._id,
          status: "processing",
          processingToken: job.processingToken,
        },
        successUpdate,
        { returnDocument: "after" },
      ).lean();

      if (!saved) return;
      safePublish(job.matchId, {
        type: "commentary",
        matchId: job.matchId,
        cycleNumber: job.cycleNumber,
        seq: job.seq,
        innings: job.innings,
        over: job.over,
        ball: job.ball,
        text: saved.text,
        fallbackText: "",
        isFallback: false,
        source,
        credentialLabel,
        status: "completed",
        generatedAt: generatedAt.toISOString(),
      });
    } catch (error) {
      logError(`[Commentary:${job.matchId}#${job.seq}] Worker failed`, error);
      const fallbackText = enableRuleBasedFallback
        ? `[Rule-based] ${job.over}.${job.ball}: Commentary generation is temporarily unavailable.`
        : "";
      try {
        await saveFailure(job, "worker_error", {
          retryable: true,
          fallbackText,
        });
      } catch (saveError) {
        logError(`[Commentary:${job.matchId}#${job.seq}] Failure state save failed`, saveError);
      }
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
    }
  }

  async function getNextPumpDelay() {
    const filter = {
      ...(matchIdScope ? { matchId: matchIdScope } : {}),
    };
    const [pending, processing] = await Promise.all([
      Commentary.findOne({
        ...filter,
        status: "pending",
        attempts: { $lt: maxAttempts },
      })
        .select("nextRetryAt")
        .sort({ nextRetryAt: 1, createdAt: 1 })
        .lean(),
      Commentary.findOne({ ...filter, status: "processing" })
        .select("processingLeaseUntil")
        .sort({ processingLeaseUntil: 1 })
        .lean(),
    ]);
    const now = Date.now();
    const times = [];
    if (pending) times.push(pending.nextRetryAt ? new Date(pending.nextRetryAt).getTime() : now);
    if (processing?.processingLeaseUntil) {
      times.push(new Date(processing.processingLeaseUntil).getTime());
    }
    if (!times.length) return null;
    return Math.max(250, Math.min(...times) - now);
  }

  function schedulePump(delayMs = 0) {
    if (!started || shuttingDown) return;
    const runAt = Date.now() + Math.max(0, delayMs);
    if (pumpTimer && pumpScheduledAt !== null && pumpScheduledAt <= runAt) return;
    if (pumpTimer) clearTimeout(pumpTimer);
    pumpScheduled = true;
    pumpScheduledAt = runAt;
    pumpTimer = setTimeout(() => {
      pumpScheduled = false;
      pumpScheduledAt = null;
      pumpTimer = null;
      void pump();
    }, Math.max(0, runAt - Date.now()));
    if (typeof pumpTimer.unref === "function") pumpTimer.unref();
  }

  async function pump() {
    if (!started || shuttingDown || pumping) return;
    pumping = true;
    try {
      await recoverExpiredProcessingJobs();
      while (started && !shuttingDown && activeCount < maxConcurrency) {
        const elapsed = Date.now() - lastRequestStartedAt;
        if (lastRequestStartedAt > 0 && elapsed < minIntervalMs) {
          schedulePump(minIntervalMs - elapsed);
          break;
        }
        const job = await claimNextJob();
        if (!job) break;
        lastRequestStartedAt = Date.now();
        activeCount += 1;
        void processClaimedJob(job)
          .finally(() => {
            activeCount -= 1;
            schedulePump(0);
          });
      }
    } catch (error) {
      logError("[Commentary] Queue pump failed", error);
    } finally {
      pumping = false;
      if (started && !shuttingDown && activeCount < maxConcurrency && !pumpTimer) {
        try {
          const delay = await getNextPumpDelay();
          if (delay !== null) schedulePump(delay);
        } catch (error) {
          logError("[Commentary] Queue reschedule failed", error);
          schedulePump(pollIntervalMs);
        }
      }
    }
  }

  async function runBackfillBatch() {
    if (backfilling || shuttingDown) return { processed: 0 };
    backfilling = true;
    const token = crypto.randomUUID();
    let shouldContinue = false;
    try {
      const now = new Date();
      const state = await CommentaryBackfillState.findOneAndUpdate(
        {
          status: "running",
          ...(matchIdScope ? { matchId: matchIdScope } : {}),
          $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }, { leaseUntil: { $exists: false } }],
        },
        {
          $set: {
            leaseToken: token,
            leaseUntil: new Date(now.getTime() + Math.max(processingLeaseMs, 60000)),
          },
        },
        { returnDocument: "after", sort: { startedAt: 1 } },
      )
        .select("+leaseToken")
        .lean();
      if (!state) return { processed: 0 };
      shouldContinue = true;

      const remaining = Math.max(0, state.targetBallCount - state.scannedBalls);
      const limit = Math.min(state.batchSize, remaining);
      const balls = limit
        ? await Ball.find({
            matchId: state.matchId,
            seq: { $gt: state.cursorSeq },
          })
            .sort({ seq: 1 })
            .limit(limit)
            .lean()
        : [];
      let jobsCreated = 0;
      for (const ball of balls) {
        const existing = await Commentary.exists(getBallKey(ball));
        if (existing) continue;
        const result = await ensureJobForBall(ball, { isBackfill: true });
        if (result.created) jobsCreated += 1;
        if (started) schedulePump(0);
      }

      const newScanned = state.scannedBalls + balls.length;
      const lastSeq = balls.length ? balls[balls.length - 1].seq : state.cursorSeq;
      const targetReached = newScanned >= state.targetBallCount;
      const moreBallsRemain =
        targetReached &&
        balls.length === limit &&
        balls.length > 0 &&
        Boolean(await Ball.exists({
          matchId: state.matchId,
          seq: { $gt: lastSeq },
        }));
      const completed = balls.length < limit || (targetReached && !moreBallsRemain);
      const pausedAtLimit = targetReached && moreBallsRemain;
      shouldContinue = !completed && !pausedAtLimit;
      const progressUpdate = {
        $set: { cursorSeq: lastSeq },
        $inc: { scannedBalls: balls.length, jobsCreated },
      };
      if (completed) {
        progressUpdate.$set.status = "completed";
        progressUpdate.$set.completedAt = new Date();
      } else if (pausedAtLimit) {
        progressUpdate.$set.status = "paused";
      }
      await CommentaryBackfillState.updateOne(
        { matchId: state.matchId, leaseToken: token },
        progressUpdate,
      );
      return {
        processed: balls.length,
        jobsCreated,
        completed,
        paused: pausedAtLimit,
      };
    } catch (error) {
      shouldContinue = true;
      logError("[Commentary] Backfill batch failed", error);
      await CommentaryBackfillState.updateOne(
        { leaseToken: token },
        { $set: { lastError: error?.name || "backfill_error" } },
      );
      return { processed: 0, error: true };
    } finally {
      await CommentaryBackfillState.updateOne(
        { leaseToken: token },
        { $set: { leaseToken: null, leaseUntil: null } },
      );
      backfilling = false;
      if (started && !shuttingDown && shouldContinue) {
        scheduleBackfill(backfillPollIntervalMs);
      }
    }
  }

  function scheduleBackfill(delayMs = 0) {
    if (!started || shuttingDown) return;
    const runAt = Date.now() + Math.max(0, delayMs);
    if (backfillTimer && backfillScheduledAt !== null && backfillScheduledAt <= runAt) return;
    if (backfillTimer) clearTimeout(backfillTimer);
    backfillScheduled = true;
    backfillScheduledAt = runAt;
    backfillTimer = setTimeout(() => {
      backfillScheduled = false;
      backfillScheduledAt = null;
      backfillTimer = null;
      void runBackfillBatch();
    }, Math.max(0, runAt - Date.now()));
    if (typeof backfillTimer.unref === "function") backfillTimer.unref();
  }

  async function start({ recover = true } = {}) {
    shuttingDown = false;
    await Promise.all([Commentary.init(), CommentaryBackfillState.init()]);
    const legacyScope = matchIdScope ? { matchId: matchIdScope } : {};
    await Commentary.updateMany(
      { ...legacyScope, attempts: { $exists: false } },
      { $set: { attempts: 0 } },
    );
    await Commentary.updateMany(
      {
        ...legacyScope,
        $or: [
          { retryCount: { $exists: false } },
          { retryCount: 0, attempts: { $gt: 1 } },
        ],
      },
      [
        {
          $set: {
            retryCount: {
              $max: [0, { $subtract: ["$attempts", 1] }],
            },
          },
        },
      ],
      { updatePipeline: true },
    );
    if (recover) await recoverExpiredProcessingJobs();
    started = true;
    schedulePump(0);
    scheduleBackfill(0);
    return { started: true };
  }

  async function startBackfill({
    matchId,
    batchSize = DEFAULT_BACKFILL_BATCH_SIZE,
    maxBalls = 100,
  } = {}) {
    if (!matchId || !Number.isInteger(maxBalls) || maxBalls < 1 || maxBalls > MAX_BACKFILL_BALLS) {
      throw new TypeError(`matchId and maxBalls (1-${MAX_BACKFILL_BALLS}) are required.`);
    }
    const safeBatchSize = Math.min(
      MAX_BACKFILL_BATCH_SIZE,
      Math.max(1, Number.isInteger(batchSize) ? batchSize : DEFAULT_BACKFILL_BATCH_SIZE),
    );
    const state = await CommentaryBackfillState.findOneAndUpdate(
      { matchId },
      {
        $set: {
          status: "running",
          cursorSeq: 0,
          batchSize: safeBatchSize,
          targetBallCount: maxBalls,
          scannedBalls: 0,
          jobsCreated: 0,
          leaseToken: null,
          leaseUntil: null,
          lastError: null,
          startedAt: new Date(),
          completedAt: null,
        },
      },
      { upsert: true, returnDocument: "after", runValidators: true },
    ).lean();
    if (started) scheduleBackfill(0);
    return state;
  }

  async function pauseBackfill(matchId) {
    const state = await CommentaryBackfillState.findOneAndUpdate(
      { matchId, status: "running" },
      { $set: { status: "paused" } },
      { returnDocument: "after" },
    ).lean();
    return state;
  }

  async function resumeBackfill({
    matchId,
    maxBalls = 100,
    batchSize,
  } = {}) {
    if (!matchId || !Number.isInteger(maxBalls) || maxBalls < 1 || maxBalls > MAX_BACKFILL_BALLS) {
      throw new TypeError(`matchId and maxBalls (1-${MAX_BACKFILL_BALLS}) are required.`);
    }
    if (
      batchSize !== undefined &&
      (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BACKFILL_BATCH_SIZE)
    ) {
      throw new TypeError(`batchSize must be between 1 and ${MAX_BACKFILL_BATCH_SIZE}.`);
    }
    const state = await CommentaryBackfillState.findOne(
      { matchId, status: "paused" },
    ).lean();
    if (!state) return null;
    const resumed = await CommentaryBackfillState.findOneAndUpdate(
      { _id: state._id, status: "paused", scannedBalls: state.scannedBalls },
      {
        $set: {
          status: "running",
          targetBallCount: state.scannedBalls + maxBalls,
          ...(Number.isInteger(batchSize)
            ? { batchSize: Math.min(MAX_BACKFILL_BATCH_SIZE, Math.max(1, batchSize)) }
            : {}),
          lastError: null,
        },
      },
      { returnDocument: "after", runValidators: true },
    ).lean();
    if (started && resumed) scheduleBackfill(0);
    return resumed;
  }

  async function retryFailedJobs({ matchId, limit = 100 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 100));
    const filter = {
      status: { $in: ["failed", "pending"] },
      $or: [{ status: "failed" }, { attempts: { $gte: maxAttempts } }],
      ...(matchId ? { matchId } : {}),
      ...(matchIdScope ? { matchId: matchIdScope } : {}),
    };
    const rows = await Commentary.find(filter).select("_id").limit(safeLimit).lean();
    const ids = rows.map((row) => row._id);
    if (!ids.length) return { requeued: 0 };
    const result = await Commentary.updateMany(
      { _id: { $in: ids } },
      {
        $set: {
          status: "pending",
          retryCount: 0,
          attempts: 0,
          nextRetryAt: new Date(),
          lastError: null,
        },
      },
    );
    if (started) schedulePump(0);
    return { requeued: result.modifiedCount || 0 };
  }

  async function getBackfillProgress() {
    const state = await CommentaryBackfillState.findOne(
      matchIdScope ? { matchId: matchIdScope } : {},
    )
      .sort({ updatedAt: -1 })
      .lean();
    if (!state) {
      return {
        matchId: null,
        status: "idle",
        cursorSeq: 0,
        scannedBalls: 0,
        targetBallCount: 0,
        jobsCreated: 0,
      };
    }
    return {
      matchId: state.matchId,
      status: state.status,
      cursorSeq: state.cursorSeq,
      scannedBalls: state.scannedBalls,
      targetBallCount: state.targetBallCount,
      jobsCreated: state.jobsCreated,
      startedAt: state.startedAt,
      completedAt: state.completedAt,
      lastError: state.lastError,
    };
  }

  async function getStats() {
    if (typeof activeClient.restore === "function") await activeClient.restore();
    const commentaryScope = matchIdScope ? { matchId: matchIdScope } : {};
    const ballScope = matchIdScope ? { matchId: matchIdScope } : {};
    const now = new Date();
    const retryCountValue = {
      $cond: [
        {
          $and: [
            { $eq: [{ $ifNull: ["$retryCount", 0] }, 0] },
            { $gt: [{ $ifNull: ["$attempts", 0] }, 1] },
          ],
        },
        { $subtract: [{ $ifNull: ["$attempts", 0] }, 1] },
        { $ifNull: ["$retryCount", 0] },
      ],
    };
    const [
      totalBalls,
      totalCommentaryRecords,
      pendingJobs,
      processingJobs,
      failedJobs,
      expiredProcessingLeases,
      oldestPending,
      retryAggregate,
      sourceRows,
      missingRows,
      backfillProgress,
    ] = await Promise.all([
      Ball.countDocuments(ballScope),
      Commentary.countDocuments(commentaryScope),
      Commentary.countDocuments({ ...commentaryScope, status: "pending" }),
      Commentary.countDocuments({ ...commentaryScope, status: "processing" }),
      Commentary.countDocuments({ ...commentaryScope, status: "failed" }),
      Commentary.countDocuments({
        ...commentaryScope,
        status: "processing",
        $or: [
          { processingLeaseUntil: { $lte: now } },
          { processingLeaseUntil: null },
          { processingLeaseUntil: { $exists: false } },
        ],
      }),
      Commentary.findOne({ ...commentaryScope, status: "pending" })
        .select("createdAt")
        .sort({ createdAt: 1 })
        .lean(),
      Commentary.aggregate([
        { $match: commentaryScope },
        {
          $group: {
            _id: null,
            retryCountTotal: { $sum: retryCountValue },
            retriedJobsCount: {
              $sum: { $cond: [{ $gt: [retryCountValue, 0] }, 1, 0] },
            },
            maxRetryCount: { $max: retryCountValue },
          },
        },
      ]),
      Commentary.aggregate([
        { $match: commentaryScope },
        {
          $group: {
            _id: {
              source: "$source",
              status: "$status",
              isFallback: "$isFallback",
              credentialLabel: "$credentialLabel",
            },
            count: { $sum: 1 },
          },
        },
      ]),
      Ball.aggregate([
        { $match: ballScope },
        {
          $lookup: {
            from: Commentary.collection.name,
            let: {
              matchId: "$matchId",
              cycleNumber: { $ifNull: ["$cycleNumber", 1] },
              innings: "$innings",
              seq: "$seq",
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$matchId", "$$matchId"] },
                      { $eq: [{ $ifNull: ["$cycleNumber", 1] }, "$$cycleNumber"] },
                      { $eq: ["$innings", "$$innings"] },
                      { $eq: ["$seq", "$$seq"] },
                    ],
                  },
                },
              },
              { $limit: 1 },
              { $project: { _id: 1 } },
            ],
            as: "commentaryRows",
          },
        },
        { $match: { commentaryRows: { $eq: [] } } },
        { $count: "count" },
      ]),
      getBackfillProgress(),
    ]);

    let primaryAICount = 0;
    let fallbackProviderAICount = 0;
    let ruleBasedFallbackCount = 0;
    for (const row of sourceRows) {
      if (row._id.source === "primary_ai") primaryAICount += row.count;
      else if (row._id.source === "fallback_provider_ai") fallbackProviderAICount += row.count;
      else if (
        row._id.source === "rule_based" ||
        row._id.isFallback === true
      ) ruleBasedFallbackCount += row.count;
      else if (row._id.status === "completed") {
        if (row._id.credentialLabel === "Commentary Fallback") fallbackProviderAICount += row.count;
        else primaryAICount += row.count;
      }
    }
    const retryStats = retryAggregate[0] || {
      retryCountTotal: 0,
      retriedJobsCount: 0,
      maxRetryCount: 0,
    };
    const aiGeneratedCount = primaryAICount + fallbackProviderAICount;
    const providerMetrics = activeClient.getPublicMetrics?.() || { providers: [] };
    return {
      totalBalls,
      totalCommentaryRecords,
      primaryAICount,
      fallbackProviderAICount,
      ruleBasedFallbackCount,
      missingCommentaryCount: missingRows[0]?.count || 0,
      pendingJobs,
      processingJobs,
      failedJobs,
      expiredProcessingLeases,
      retryCounts: {
        retryCountTotal: retryStats.retryCountTotal,
        retriedJobsCount: retryStats.retriedJobsCount,
        maxRetryCount: retryStats.maxRetryCount,
      },
      oldestPendingJobAgeMs: oldestPending?.createdAt
        ? Math.max(0, Date.now() - new Date(oldestPending.createdAt).getTime())
        : null,
      activeProviderCooldowns: (providerMetrics.providers || []).filter(
        (provider) => provider.cooldownRemainingMs > 0,
      ),
      providerMetrics,
      backfillProgress,
      successfulAIGenerationRate: totalBalls
        ? Number(((aiGeneratedCount / totalBalls) * 100).toFixed(2))
        : 0,
      activeCount: activeCount + processingJobs,
      queuedCount: pendingJobs,
      lastLatencyMs,
      maxAttempts,
      shuttingDown,
    };
  }

  async function waitForIdle(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const active = await Commentary.countDocuments({
        status: "processing",
        ...(matchIdScope ? { matchId: matchIdScope } : {}),
      });
      const eligible = await Commentary.countDocuments({
        status: "pending",
        attempts: { $lt: maxAttempts },
        $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: new Date() } }],
        ...(matchIdScope ? { matchId: matchIdScope } : {}),
      });
      if (activeCount === 0 && active === 0 && eligible === 0 && !backfilling) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function shutdown(timeoutMs = 3000) {
    shuttingDown = true;
    started = false;
    if (pumpTimer) clearTimeout(pumpTimer);
    if (backfillTimer) clearTimeout(backfillTimer);
    pumpTimer = null;
    backfillTimer = null;
    pumpScheduledAt = null;
    backfillScheduledAt = null;
    pumpScheduled = false;
    backfillScheduled = false;
    const deadline = Date.now() + timeoutMs;
    while (activeCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  return {
    enqueueBall,
    getStats,
    start,
    shutdown,
    waitForIdle,
    recoverExpiredProcessingJobs,
    runBackfillBatch,
    startBackfill,
    pauseBackfill,
    resumeBackfill,
    retryFailedJobs,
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
          source: "$source",
          status: "$status",
          isFallback: "$isFallback",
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
    if (row._id.source === "primary_ai" && row._id.status === "completed") {
      completedCount += row.count;
      primaryCount += row.count;
    } else if (
      row._id.source === "fallback_provider_ai" &&
      row._id.status === "completed"
    ) {
      completedCount += row.count;
      fallbackCount += row.count;
    } else if (
      row._id.source === "rule_based" ||
      row._id.isFallback === true
    ) {
      ruleBasedCount += row.count;
    } else if (row._id.status === "completed") {
      completedCount += row.count;
      if (row._id.credentialLabel === "Commentary Fallback") fallbackCount += row.count;
      else primaryCount += row.count;
    }
  }
  return { completedCount, primaryCount, fallbackCount, ruleBasedCount };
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
