const Commentary = require("../models/Commentary");
const commentaryProviderRouter = require("./commentaryProviderRouter");
const websocketService = require("./websocketService");

const MAX_QUEUE_SIZE = 60;
const BATCH_SYSTEM_INSTRUCTION = [
  "You are a concise cricket commentator.",
  "Use ONLY the verified JSON facts in the user message.",
  "Return strict JSON with exactly one commentary line per input ball.",
  "Shape: {\"commentaries\":[{\"seq\":number,\"text\":string}]}.",
  "Never invent players, runs, wickets, extras, overs, or match context.",
  "Never change a sequence number.",
  "Each text is one short sentence, maximum 30 words, plain text.",
].join(" ");

function readPositiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function cleanLine(rawText) {
  if (typeof rawText !== "string") return "";
  return rawText.replace(/^["'`]+|["'`]+$/g, "").replace(/[*_#]+/g, "").replace(/\s+/g, " ").trim().slice(0, 360);
}

function contradictsBall(ball, text) {
  const line = text.toLowerCase();
  const runs = Number(ball.runs);
  const total = Number(ball.totalRuns);
  const six = runs === 6 || total === 6;
  const four = runs === 4 || total === 4;
  if (/\b(six|sixer)\b/.test(line) && !six) return true;
  if (/\b(four|boundary)\b/.test(line) && !four && !six) return true;
  if (/\b(wicket|bowled|stumped|run out|lbw)\b/.test(line) && !ball.wicket) return true;
  return false;
}

function parseBatchCommentary(rawText, balls) {
  if (typeof rawText !== "string") return null;
  const start = rawText.indexOf("{");
  const end = rawText.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawText.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed?.commentaries)) return null;
  const expected = new Set(balls.map((ball) => ball.seq));
  const bySeq = new Map();
  for (const row of parsed.commentaries) {
    const seq = Number(row?.seq);
    const text = cleanLine(row?.text);
    if (!expected.has(seq) || !text || bySeq.has(seq)) return null;
    const ball = balls.find((item) => item.seq === seq);
    if (contradictsBall(ball, text)) return null;
    bySeq.set(seq, text);
  }
  if (bySeq.size !== expected.size) return null;
  return balls.map((ball) => ({ seq: ball.seq, text: bySeq.get(ball.seq) }));
}

function buildBatchPrompt({ match, balls }) {
  const facts = {
    matchId: balls[0]?.matchId || null,
    title: match?.title || null,
    cycleNumber: balls[0]?.cycleNumber ?? match?.cycleNumber ?? 1,
    innings: balls[0]?.innings ?? null,
    battingTeam: match?.battingTeam || null,
    bowlingTeam: match?.bowlingTeam || null,
    score: match && typeof match.score === "number" && typeof match.wickets === "number"
      ? `${match.score}/${match.wickets}`
      : null,
    overs: match?.currentOver || null,
    target: balls[0]?.innings === 2 ? match?.target ?? null : null,
    balls: balls.map((ball) => ({
      seq: ball.seq,
      over: ball.over,
      ball: ball.ball,
      batter: ball.batter || null,
      bowler: ball.bowler || null,
      runs: ball.runs,
      extras: ball.extras,
      extraType: ball.extraType,
      totalRuns: ball.totalRuns,
      wicket: Boolean(ball.wicket),
      wicketType: ball.wicket ? ball.wicketType || null : null,
      legalDelivery: Boolean(ball.legalDelivery),
      summary: ball.summary || null,
    })),
  };
  return `Write one commentary line for every ball. Return strict JSON only.\n${JSON.stringify(facts)}`;
}

function isHighPriority(ball, match) {
  if (!ball) return false;
  if (ball.wicket || Number(ball.runs) === 4 || Number(ball.runs) === 6) return true;
  const score = Number(match?.score);
  const added = Number(ball.totalRuns);
  if (Number.isFinite(score) && Number.isFinite(added) && added > 0) {
    const before = score - added;
    if ([50, 100, 150, 200].some((mark) => before < mark && score >= mark)) return true;
  }
  const wickets = Number(match?.wickets);
  if (ball.wicket && [3, 5].includes(wickets)) return true;
  return false;
}

function createBatchedCommentaryService({
  router = commentaryProviderRouter,
  commentaryModel = Commentary,
  eventPublisher = (matchId, payload) => websocketService.publishEvent(matchId, payload),
  batchSize = readPositiveInt("COMMENTARY_BATCH_SIZE", 3),
  maxWaitMs = readPositiveInt("COMMENTARY_BATCH_MAX_WAIT_MS", 8000),
  maxConcurrent = readPositiveInt("COMMENTARY_MAX_CONCURRENT_REQUESTS", 2),
  maxQueueSize = MAX_QUEUE_SIZE,
  logger = console,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const groups = new Map();
  const seen = new Set();
  const flushWaiters = [];
  let activeCount = 0;
  let shuttingDown = false;
  let batches = 0;
  let batchedBalls = 0;
  let totalLatencyMs = 0;
  let fallbackEntries = 0;
  let aiEntries = 0;
  let droppedForBacklog = 0;

  function helpers() {
    return require("./commentaryService");
  }

  function aiEnabled() {
    return String(process.env.COMMENTARY_AI_ENABLED || "true").toLowerCase() !== "false";
  }

  function queuedBalls() {
    let count = 0;
    for (const group of groups.values()) count += group.balls.length;
    return count;
  }

  function oldestQueuedAt() {
    let oldest = null;
    for (const group of groups.values()) {
      for (const job of group.balls) {
        if (oldest === null || job.enqueuedAt < oldest) oldest = job.enqueuedAt;
      }
    }
    return oldest;
  }

  function publish(matchId, payload) {
    try {
      eventPublisher(matchId, payload);
    } catch (error) {
      logger.error(`[Commentary] Broadcast failed: ${error?.name || "Error"}`);
    }
  }

  async function saveImmediate(ball, match) {
    const { buildRuleBasedFallbackCommentary } = helpers();
    const fallbackText = buildRuleBasedFallbackCommentary({ ball, match });
    const cycleNumber = ball.cycleNumber ?? match?.cycleNumber ?? 1;
    const payload = {
      type: "commentary",
      matchId: ball.matchId,
      cycleNumber,
      seq: ball.seq,
      innings: ball.innings,
      over: ball.over,
      ball: ball.ball,
      text: "",
      fallbackText,
      isFallback: true,
      provider: null,
      credentialLabel: null,
      status: "failed",
      errorCode: null,
      generatedAt: null,
    };
    if (ball.id || ball._id) {
      await commentaryModel.findOneAndUpdate(
        { matchId: ball.matchId, seq: ball.seq, status: { $ne: "completed" } },
        {
          $setOnInsert: {
            matchId: ball.matchId,
            ballId: ball.id || ball._id,
            seq: ball.seq,
            innings: ball.innings,
            over: ball.over,
            ball: ball.ball,
            attempts: 0,
          },
          $set: {
            cycleNumber,
            status: "failed",
            text: "",
            fallbackText,
            isFallback: true,
            provider: null,
            credentialLabel: null,
            errorCode: null,
          },
        },
        { upsert: true, returnDocument: "after" },
      );
    }
    fallbackEntries += 1;
    publish(ball.matchId, payload);
    return payload;
  }

  async function saveAi(job, line, provider, credentialLabel) {
    const generatedAt = new Date();
    const updated = await commentaryModel.findOneAndUpdate(
      { matchId: job.ball.matchId, seq: job.ball.seq, status: { $ne: "completed" } },
      {
        $set: {
          text: line.text,
          status: "completed",
          isFallback: false,
          provider,
          credentialLabel: credentialLabel || null,
          errorCode: null,
          generatedAt,
        },
      },
      { returnDocument: "after" },
    );
    if (!updated) return;
    aiEntries += 1;
    publish(job.ball.matchId, {
      type: "commentary",
      matchId: job.ball.matchId,
      cycleNumber: job.ball.cycleNumber ?? job.match?.cycleNumber ?? 1,
      seq: job.ball.seq,
      innings: job.ball.innings,
      over: job.ball.over,
      ball: job.ball.ball,
      text: line.text,
      fallbackText: updated.fallbackText || "",
      isFallback: false,
      provider,
      credentialLabel: credentialLabel || null,
      status: "completed",
      errorCode: null,
      generatedAt: generatedAt.toISOString(),
    });
  }

  function scheduleFlush(group, delayMs) {
    if (group.timer) {
      if (delayMs === 0) {
        clearTimer(group.timer);
        group.timer = null;
      } else {
        return;
      }
    }
    group.timer = setTimer(() => {
      group.timer = null;
      void runFlush(group);
    }, delayMs);
    if (typeof group.timer?.unref === "function") group.timer.unref();
  }

  function takeBatch(group) {
    const jobs = group.balls.splice(0, batchSize);
    if (group.balls.length === 0) {
      if (group.timer) clearTimer(group.timer);
      groups.delete(group.key);
    } else if (!group.timer) {
      const priorityWaiting = group.balls.some((job) => isHighPriority(job.ball, job.match));
      scheduleFlush(group, priorityWaiting || group.balls.length >= batchSize ? 0 : maxWaitMs);
    }
    return jobs;
  }

  async function runFlush(group) {
    if (shuttingDown || group.balls.length === 0) return;
    if (activeCount >= maxConcurrent) {
      await new Promise((resolve) => flushWaiters.push(resolve));
      if (shuttingDown || group.balls.length === 0) return;
    }
    const jobs = takeBatch(group);
    if (jobs.length === 0) return;
    activeCount += 1;
    const balls = jobs.map((job) => job.ball);
    try {
      const result = await router.generateText({
        systemInstruction: BATCH_SYSTEM_INSTRUCTION,
        prompt: buildBatchPrompt({ match: jobs[jobs.length - 1].match, balls }),
      });
      batches += 1;
      batchedBalls += balls.length;
      if (typeof result?.latencyMs === "number") totalLatencyMs += result.latencyMs;
      const parsed = result?.ok ? parseBatchCommentary(result.text, balls) : null;
      if (!parsed) return;
      for (const job of jobs) {
        const line = parsed.find((item) => item.seq === job.ball.seq);
        if (!line) continue;
        await saveAi(job, line, result.provider, result.credentialLabel);
      }
    } catch (error) {
      logger.error(`[Commentary] Batch failed: ${error?.name || "Error"}`);
    } finally {
      activeCount -= 1;
      const next = flushWaiters.shift();
      if (next) next();
    }
  }

  function enqueueBall({ ball, match } = {}) {
    try {
      if (shuttingDown || !ball?.matchId || !Number.isInteger(ball.seq)) {
        return { queued: false, reason: "invalid_or_shutting_down" };
      }
      const seenKey = `${ball.matchId}:${ball.cycleNumber ?? match?.cycleNumber ?? 1}:${ball.innings}:${ball.seq}`;
      if (seen.has(seenKey)) return { queued: false, reason: "duplicate" };
      seen.add(seenKey);
      void (async () => {
        try {
          await saveImmediate(ball, match);
        } catch (error) {
          if (error?.code !== 11000) {
            logger.error(`[Commentary] Immediate fallback failed: ${error?.name || "Error"}`);
          }
        }
        if (!aiEnabled() || shuttingDown) return;
        if (queuedBalls() >= maxQueueSize) {
          droppedForBacklog += 1;
          return;
        }
        const key = `${ball.matchId}|${ball.cycleNumber ?? match?.cycleNumber ?? 1}|${ball.innings}`;
        let group = groups.get(key);
        if (!group) {
          group = { key, balls: [], timer: null };
          groups.set(key, group);
        }
        group.balls.push({ ball, match, enqueuedAt: Date.now() });
        if (isHighPriority(ball, match) || group.balls.length >= batchSize) scheduleFlush(group, 0);
        else if (!group.timer) scheduleFlush(group, maxWaitMs);
      })();
      return { queued: true };
    } catch (error) {
      logger.error(`[Commentary] Enqueue error: ${error?.name || "Error"}`);
      return { queued: false, reason: "error" };
    }
  }

  async function waitForIdle(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pendingTimers = [...groups.values()].some((group) => group.timer);
      if (activeCount === 0 && queuedBalls() === 0 && !pendingTimers && flushWaiters.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  async function shutdown() {
    shuttingDown = true;
    for (const group of groups.values()) {
      if (group.timer) clearTimer(group.timer);
    }
    groups.clear();
    while (flushWaiters.length > 0) flushWaiters.shift()();
  }

  function getStats() {
    const oldest = oldestQueuedAt();
    const routing = router.getPublicMetrics?.() || null;
    return {
      activeCount,
      queuedCount: queuedBalls(),
      trackedCount: seen.size,
      retryScheduledCount: 0,
      lastLatencyMs: batches > 0 ? Math.round(totalLatencyMs / batches) : null,
      shuttingDown,
      batches,
      averageBatchSize: batches > 0 ? Number((batchedBalls / batches).toFixed(2)) : 0,
      fallbackEntries,
      aiEntries,
      droppedForBacklog,
      oldestQueuedAgeMs: oldest === null ? 0 : Math.max(0, Date.now() - oldest),
      stuckJobs: [...groups.values()].reduce((count, group) => (
        count + group.balls.filter((job) => Date.now() - job.enqueuedAt > maxWaitMs + 1000).length
      ), 0),
      commentaryRouting: routing,
    };
  }

  return { enqueueBall, getStats, shutdown, waitForIdle };
}

module.exports = {
  BATCH_SYSTEM_INSTRUCTION,
  buildBatchPrompt,
  createBatchedCommentaryService,
  isHighPriority,
  parseBatchCommentary,
};
