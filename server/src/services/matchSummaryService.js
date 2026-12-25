const Ball = require("../models/Ball");
const Match = require("../models/Match");
const MatchSummary = require("../models/MatchSummary");
const { MILESTONE_TYPES } = require("../models/MatchSummary");
const { createAIProviderClient } = require("./aiProvider");
const { hasUnsupportedNumericClaims } = require("./aiGrounding");
const { computeMatchStats } = require("./askMatchService");
const { getCycleQuery } = require("./matchService");
const { calculateInningsScore } = require("./scoringService");

const SUMMARY_SYSTEM_INSTRUCTION = [
  "You are a concise cricket analyst producing milestone summaries from verified JSON data ONLY.",
  "Never invent player names, runs, wickets, overs, or match results.",
  "Every numerical claim must match the verified JSON facts; write numerical values as digits.",
  "Return ONLY valid JSON with exact keys:",
  '{"summary":"2-3 concise sentences","highlights":["highlight 1","highlight 2","highlight 3"],"turningPoint":"1 sentence","topPerformances":"1 sentence"}',
].join(" ");

function extractJsonObject(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function formatSummaryDTO(doc) {
  return {
    id: doc._id ? doc._id.toString() : undefined,
    matchId: doc.matchId,
    cycleNumber: doc.cycleNumber ?? 1,
    milestoneType: doc.milestoneType,
    innings: doc.innings ?? null,
    summary: doc.summary || "",
    highlights: Array.isArray(doc.highlights) ? doc.highlights.slice(0, 3) : [],
    turningPoint: doc.turningPoint || "",
    topPerformances: doc.topPerformances || "",
    status: doc.status,
    errorCode: doc.errorCode ?? null,
    provider: doc.provider ?? null,
    model: doc.model ?? null,
    generatedAt: doc.generatedAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

function parseSummaryPayload(rawText) {
  const parsed = extractJsonObject(rawText);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.summary !== "string" ||
    !Array.isArray(parsed.highlights) ||
    parsed.highlights.length !== 3
  ) {
    return null;
  }
  const summary = parsed.summary.trim().slice(0, 1200);
  if (!summary) return null;

  const highlights = Array.isArray(parsed.highlights)
    ? parsed.highlights
        .filter((h) => typeof h === "string" && h.trim().length > 0)
        .map((h) => h.trim().slice(0, 220))
        .slice(0, 3)
    : [];

  return {
    summary,
    highlights,
    turningPoint:
      typeof parsed.turningPoint === "string"
        ? parsed.turningPoint.trim().slice(0, 400)
        : "",
    topPerformances:
      typeof parsed.topPerformances === "string"
        ? parsed.topPerformances.trim().slice(0, 400)
        : "",
  };
}

function createMatchSummaryService({
  aiClient,
  logger = console,
} = {}) {
  const activeClient =
    aiClient || createAIProviderClient({ moduleName: "match_summary", tag: "MatchSummary", logger });

  async function buildMilestoneFacts({ match, cycleNumber, milestoneType }) {
    const cycleFilter = getCycleQuery(cycleNumber);
    const innings1Balls = await Ball.find({
      matchId: match.matchId,
      innings: 1,
      ...cycleFilter,
    })
      .sort({ seq: 1 })
      .select("seq innings over ball batter bowler runs extras extraType wicket wicketType legalDelivery totalRuns")
      .lean();

    const innings2Balls =
      milestoneType === "innings_1"
        ? []
        : await Ball.find({
            matchId: match.matchId,
            innings: 2,
            ...cycleFilter,
          })
            .sort({ seq: 1 })
            .select("seq innings over ball batter bowler runs extras extraType wicket wicketType legalDelivery totalRuns")
            .lean();

    const inn1Score = calculateInningsScore(innings1Balls, 1);
    const inn2Score = calculateInningsScore(innings2Balls, 2);

    const inn1Stats = computeMatchStats(
      { ...match, currentInnings: 1, battingTeam: match.teams?.home?.name || match.battingTeam, bowlingTeam: match.teams?.away?.name || match.bowlingTeam },
      innings1Balls,
    );
    const inn2Stats =
      innings2Balls.length > 0
        ? computeMatchStats(
            { ...match, currentInnings: 2, battingTeam: match.teams?.away?.name || match.battingTeam, bowlingTeam: match.teams?.home?.name || match.bowlingTeam },
            innings2Balls,
          )
        : null;

    return {
      matchId: match.matchId,
      title: match.title,
      cycleNumber,
      milestoneType,
      result: match.result || match.lastCompletedCycleResult || null,
      target: match.target ?? null,
      innings1: {
        score: `${inn1Score.runs}/${inn1Score.wickets}`,
        overs: inn1Score.over,
        runRate: inn1Score.runRate,
        extras: inn1Score.extras.total,
        boundaries: inn1Stats.boundaries,
        topScorer: inn1Stats.topScorer,
        topBowler: inn1Stats.topBowler,
      },
      ...(inn2Stats
        ? {
            innings2: {
              score: `${inn2Score.runs}/${inn2Score.wickets}`,
              overs: inn2Score.over,
              runRate: inn2Score.runRate,
              extras: inn2Score.extras.total,
              boundaries: inn2Stats.boundaries,
              topScorer: inn2Stats.topScorer,
              topBowler: inn2Stats.topBowler,
            },
          }
        : {}),
    };
  }

  /**
   * Generates and persists a milestone summary once, reusing completed summaries
   * from MongoDB without calling Gemini again unless `forceRetry` is true.
   */
  async function generateMilestoneSummary({
    matchId,
    milestoneType,
    cycleNumber,
    forceRetry = false,
  }) {
    if (!MILESTONE_TYPES.includes(milestoneType)) {
      const error = new Error(
        `Invalid milestoneType. Allowed: ${MILESTONE_TYPES.join(", ")}.`,
      );
      error.statusCode = 400;
      error.code = "INVALID_MILESTONE";
      throw error;
    }

    const match = await Match.findOne({ matchId }).lean();
    if (!match) {
      const error = new Error("Match not found.");
      error.statusCode = 404;
      error.code = "MATCH_NOT_FOUND";
      throw error;
    }

    const resolvedCycle =
      Number.isInteger(cycleNumber) && cycleNumber >= 1
        ? cycleNumber
        : match.cycleNumber ?? 1;
    const innings =
      milestoneType === "innings_1"
        ? 1
        : milestoneType === "innings_2"
          ? 2
          : null;

    // Reuse existing completed summary without calling Gemini again!
    const existing = await MatchSummary.findOne({
      matchId,
      cycleNumber: resolvedCycle,
      milestoneType,
    }).lean();

    if (existing && existing.status === "completed" && !forceRetry) {
      return { summary: formatSummaryDTO(existing), reused: true };
    }
    if (existing && existing.status === "failed" && !forceRetry) {
      return {
        summary: formatSummaryDTO(existing),
        reused: true,
        ok: false,
        statusCode: 503,
        message: "The previous match summary attempt failed. An admin can retry it safely.",
      };
    }

    // Reserve pending doc atomically.
    const doc = await MatchSummary.findOneAndUpdate(
      { matchId, cycleNumber: resolvedCycle, milestoneType },
      {
        $setOnInsert: { matchId, cycleNumber: resolvedCycle, milestoneType, innings },
        $set: { status: "pending", errorCode: null },
      },
      { upsert: true, returnDocument: "after" },
    );

    const facts = await buildMilestoneFacts({
      match,
      cycleNumber: resolvedCycle,
      milestoneType,
    });

    const aiResult = await activeClient.generateText({
      prompt: `Generate a cricket milestone summary strictly from these verified facts:\n${JSON.stringify(facts)}`,
      systemInstruction: SUMMARY_SYSTEM_INSTRUCTION,
      temperature: 0.2,
      maxOutputTokens: 320,
      responseMimeType: "application/json",
      dedupeKey: `${matchId}:c${resolvedCycle}:${milestoneType}`,
    });

    if (!aiResult.ok) {
      const failed = await MatchSummary.findOneAndUpdate(
        { _id: doc._id },
        {
          $set: {
            status: "failed",
            errorCode: aiResult.errorCode || "ai_unavailable",
            provider: aiResult.provider || activeClient.provider || null,
            model: activeClient.model || null,
          },
        },
        { returnDocument: "after" },
      ).lean();

      return {
        summary: formatSummaryDTO(failed),
        reused: false,
        ok: false,
        statusCode: aiResult.statusCode || 503,
        message: aiResult.message || "Match summary is temporarily unavailable.",
      };
    }

    const parsed = parseSummaryPayload(aiResult.text);
    const hasUngroundedNumbers = parsed && hasUnsupportedNumericClaims(JSON.stringify(parsed), facts);
    if (!parsed || hasUngroundedNumbers) {
      const errorCode = hasUngroundedNumbers ? "ungrounded_response" : "invalid_response";
      const failed = await MatchSummary.findOneAndUpdate(
        { _id: doc._id },
        {
          $set: {
            status: "failed",
            errorCode,
            provider: aiResult.provider || activeClient.provider || null,
            model: aiResult.model || activeClient.model || null,
          },
        },
        { returnDocument: "after" },
      ).lean();

      return {
        summary: formatSummaryDTO(failed),
        reused: false,
        ok: false,
        statusCode: 503,
        message: hasUngroundedNumbers
          ? "Match summary could not be verified against stored match data. Please retry."
          : "Match summary returned an invalid format. Please retry.",
      };
    }

    const updated = await MatchSummary.findOneAndUpdate(
      { _id: doc._id },
      {
        $set: {
          ...parsed,
          status: "completed",
          errorCode: null,
          provider: aiResult.provider || activeClient.provider || null,
          model: aiResult.model || activeClient.model || null,
          generatedAt: new Date(),
        },
      },
      { returnDocument: "after" },
    ).lean();

    return {
      summary: formatSummaryDTO(updated),
      reused: false,
      ok: true,
    };
  }

  async function getSummariesByMatch(matchId, { cycleNumber = null } = {}) {
    const filter = { matchId };
    if (Number.isInteger(cycleNumber) && cycleNumber >= 1) {
      filter.cycleNumber = cycleNumber;
    }
    const rows = await MatchSummary.find(filter)
      .sort({ cycleNumber: -1, createdAt: -1 })
      .limit(20)
      .lean();
    return rows.map(formatSummaryDTO);
  }

  return {
    generateMilestoneSummary,
    getSummariesByMatch,
    parseSummaryPayload,
  };
}

const defaultMatchSummaryService = createMatchSummaryService();

module.exports = defaultMatchSummaryService;
module.exports.MILESTONE_TYPES = MILESTONE_TYPES;
module.exports.createMatchSummaryService = createMatchSummaryService;
module.exports.formatSummaryDTO = formatSummaryDTO;
module.exports.parseSummaryPayload = parseSummaryPayload;
