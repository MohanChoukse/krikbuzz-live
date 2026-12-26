require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const express = require("express");
const mongoose = require("mongoose");
const { createCommunityController } = require("../src/controllers/communityController");
const connectDB = require("../src/config/db");
const { authenticateToken, requireRole } = require("../src/middleware/auth");
const Ball = require("../src/models/Ball");
const ChatMessage = require("../src/models/ChatMessage");
const Match = require("../src/models/Match");
const Prediction = require("../src/models/Prediction");
const User = require("../src/models/User");
const {
  ChatRateLimiter,
  createChatRateLimitMiddleware,
} = require("../src/services/chatRateLimiter");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const { createModerationService } = require("../src/services/moderationService");
const {
  calculateOverRunsAndCompletion,
  calculatePredictionPoints,
  getRunsBucket,
  scoreCompletedOver,
} = require("../src/services/predictionService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

function makeMockGeminiFetch(responseText, { ok = true, status = 200 } = {}) {
  return async () => ({
    ok,
    status,
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [{ text: responseText }],
          },
        },
      ],
    }),
  });
}

test("chat rate limiter enforces 5 messages per 10 seconds per user", () => {
  let fakeNow = 100000;
  const limiter = new ChatRateLimiter({
    maxMessages: 5,
    windowMs: 10000,
    now: () => fakeNow,
  });

  // User A sends 5 allowed messages
  for (let i = 0; i < 5; i++) {
    assert.equal(limiter.consume("user-a").allowed, true);
    fakeNow += 500;
  }

  // 6th message within window is rejected
  const blocked = limiter.consume("user-a");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);

  // User B has an independent limit
  assert.equal(limiter.consume("user-b").allowed, true);

  // Advance past the 10-second window for user A's oldest message
  fakeNow = 110001;
  assert.equal(limiter.consume("user-a").allowed, true);
});

test("AI moderation service handles approve, block, and failure modes safely", async () => {
  const logs = [];
  const captureLogger = {
    error: (...args) => logs.push(args),
  };
  const fakeKey = "super-secret-test-key-12345";

  // 1. Valid approved response (verifies header & endpoint path, never key in URL)
  let capturedRequest = null;
  const approving = createModerationService({
    getApiKey: () => fakeKey,
    fetchImpl: async (url, init) => {
      capturedRequest = { url, init };
      return makeMockGeminiFetch(
        JSON.stringify({ allowed: true, category: "safe", reason: "Sports banter" }),
      )();
    },
    logger: captureLogger,
  });
  const okResult = await approving.moderateMessage("What a six by Rohit!");
  assert.equal(okResult.allowed, true);
  assert.equal(okResult.statusCode, 200);
  assert.equal(
    capturedRequest.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
  );
  assert.equal(capturedRequest.init.headers["x-goog-api-key"], fakeKey);
  assert.equal(capturedRequest.url.includes(fakeKey), false);

  // 2. Blocked message -> 422
  const blocking = createModerationService({
    getApiKey: () => fakeKey,
    fetchImpl: makeMockGeminiFetch(
      JSON.stringify({
        allowed: false,
        category: "abuse",
        reason: "Contains abusive language.",
      }),
    ),
    logger: captureLogger,
  });
  const blockedResult = await blocking.moderateMessage("abusive text");
  assert.equal(blockedResult.allowed, false);
  assert.equal(blockedResult.statusCode, 422);

  // 3. Invalid API key (401) -> 503 fail-closed, key redacted in logs
  logs.length = 0;
  const invalidKey = createModerationService({
    getApiKey: () => fakeKey,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({
        error: { status: "UNAUTHENTICATED", message: `API key invalid: ${fakeKey}` },
      }),
    }),
    logger: captureLogger,
  });
  const invalidKeyResult = await invalidKey.moderateMessage("hello");
  assert.equal(invalidKeyResult.allowed, false);
  assert.equal(invalidKeyResult.statusCode, 503);
  assert.equal(invalidKeyResult.category, "invalid_api_key");
  const serializedLogs401 = JSON.stringify(logs);
  assert.equal(serializedLogs401.includes(fakeKey), false);
  assert.match(serializedLogs401, /401/);
  assert.match(serializedLogs401, /gemini-3\.5-flash-lite/);

  // 4. Unsupported model / 404 -> 503 fail-closed with safe diagnostic log
  logs.length = 0;
  const notFound = createModerationService({
    getApiKey: () => fakeKey,
    model: "gemini-old-removed",
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      json: async () => ({
        error: { status: "NOT_FOUND", message: "Model is no longer available." },
      }),
    }),
    logger: captureLogger,
  });
  const notFoundResult = await notFound.moderateMessage("hello");
  assert.equal(notFoundResult.allowed, false);
  assert.equal(notFoundResult.statusCode, 503);
  assert.equal(notFoundResult.category, "model_not_found");
  assert.match(JSON.stringify(logs), /gemini-old-removed/);
  assert.match(JSON.stringify(logs), /\/v1beta\/models\/gemini-old-removed:generateContent/);

  // 5. Rate limit / 429 -> 503 fail-closed
  const rateLimited = createModerationService({
    getApiKey: () => fakeKey,
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      json: async () => ({
        error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded." },
      }),
    }),
    logger: captureLogger,
  });
  const rlResult = await rateLimited.moderateMessage("hello");
  assert.equal(rlResult.allowed, false);
  assert.equal(rlResult.statusCode, 503);
  assert.equal(rlResult.category, "rate_limited");

  // 6. Server error / 500 -> 503 fail-closed
  const httpFail = createModerationService({
    getApiKey: () => fakeKey,
    fetchImpl: makeMockGeminiFetch("", { ok: false, status: 500 }),
    logger: captureLogger,
  });
  const httpFailResult = await httpFail.moderateMessage("hello");
  assert.equal(httpFailResult.allowed, false);
  assert.equal(httpFailResult.statusCode, 503);
  assert.equal(httpFailResult.category, "provider_error");

  // 7. Malformed response JSON -> 503 fail-closed
  const badJson = createModerationService({
    getApiKey: () => fakeKey,
    fetchImpl: makeMockGeminiFetch("not json at all"),
    logger: captureLogger,
  });
  assert.equal((await badJson.moderateMessage("hello")).statusCode, 503);

  // 8. Network timeout (AbortError) -> 503 fail-closed
  const timeoutService = createModerationService({
    getApiKey: () => fakeKey,
    timeoutMs: 15,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
    logger: captureLogger,
  });
  const timeoutResult = await timeoutService.moderateMessage("hello");
  assert.equal(timeoutResult.allowed, false);
  assert.equal(timeoutResult.statusCode, 503);
  assert.equal(timeoutResult.category, "timeout");

  // 9. Missing API key -> 503 fail-closed
  const missingKey = createModerationService({
    getApiKey: () => "",
    logger: captureLogger,
  });
  assert.equal((await missingKey.moderateMessage("hello")).statusCode, 503);
});

test("prediction scoring covers all 9 bucket combinations and cricket extras", () => {
  const matrix = [
    ["0-5", "0-5", 10, true],
    ["0-5", "6-10", 3, false],
    ["0-5", "11+", 0, false],
    ["6-10", "0-5", 3, false],
    ["6-10", "6-10", 10, true],
    ["6-10", "11+", 3, false],
    ["11+", "0-5", 0, false],
    ["11+", "6-10", 3, false],
    ["11+", "11+", 10, true],
  ];

  for (const [predicted, actual, expectedPoints, expectedExact] of matrix) {
    const res = calculatePredictionPoints(predicted, actual);
    assert.equal(res.points, expectedPoints, `${predicted} vs ${actual}`);
    assert.equal(res.isExact, expectedExact, `${predicted} vs ${actual}`);
  }

  assert.equal(getRunsBucket(0), "0-5");
  assert.equal(getRunsBucket(5), "0-5");
  assert.equal(getRunsBucket(6), "6-10");
  assert.equal(getRunsBucket(10), "6-10");
  assert.equal(getRunsBucket(11), "11+");

  // 6 deliveries containing 1 wide -> only 5 legal balls, NOT complete!
  const incompleteOver = [
    { innings: 1, seq: 1, runs: 1, extras: 0, extraType: "none", legalDelivery: true, wicket: false, totalRuns: 1 },
    { innings: 1, seq: 2, runs: 0, extras: 1, extraType: "wide", legalDelivery: false, wicket: false, totalRuns: 1 },
    { innings: 1, seq: 3, runs: 2, extras: 0, extraType: "none", legalDelivery: true, wicket: false, totalRuns: 2 },
    { innings: 1, seq: 4, runs: 0, extras: 0, extraType: "none", legalDelivery: true, wicket: false, totalRuns: 0 },
    { innings: 1, seq: 5, runs: 4, extras: 0, extraType: "none", legalDelivery: true, wicket: false, totalRuns: 4 },
    { innings: 1, seq: 6, runs: 1, extras: 0, extraType: "none", legalDelivery: true, wicket: false, totalRuns: 1 },
  ];
  const incSummary = calculateOverRunsAndCompletion(incompleteOver);
  assert.equal(incSummary.completed, false);
  assert.equal(incSummary.legalBalls, 5);
  assert.equal(incSummary.totalRuns, 9); // includes wide extra

  // Add 6th legal ball (no-ball + 6th legal ball) -> 11+ bucket with extras included
  const completeOver = [
    ...incompleteOver,
    { innings: 1, seq: 7, runs: 1, extras: 1, extraType: "no-ball", legalDelivery: false, wicket: false, totalRuns: 2 },
    { innings: 1, seq: 8, runs: 0, extras: 0, extraType: "none", legalDelivery: true, wicket: false, totalRuns: 0 },
  ];
  const compSummary = calculateOverRunsAndCompletion(completeOver);
  assert.equal(compSummary.completed, true);
  assert.equal(compSummary.legalBalls, 6);
  assert.equal(compSummary.totalRuns, 11); // 9 + 1(bat) + 1(nb)
  assert.equal(compSummary.bucket, "11+");
});

test("chat, moderation, rate limit, predictions, scoring, and leaderboard APIs", async (t) => {
  await connectDB();
  await Promise.all([
    Ball.init(),
    ChatMessage.init(),
    Match.init(),
    Prediction.init(),
    User.init(),
  ]);

  const matchId = `comm-${crypto.randomUUID().slice(0, 8)}`;
  const otherMatchId = `comm-o-${crypto.randomUUID().slice(0, 8)}`;
  const createdEmails = [];

  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fan1Email = `c-fan1-${crypto.randomUUID()}@example.com`;
  const fan2Email = `c-fan2-${crypto.randomUUID()}@example.com`;
  const fan3Email = `c-fan3-${crypto.randomUUID()}@example.com`;
  const adminEmail = `c-admin-${crypto.randomUUID()}@example.com`;
  createdEmails.push(fan1Email, fan2Email, fan3Email, adminEmail);

  const [fan1, fan2, fan3, admin] = await User.insertMany([
    { name: "Mohan", email: fan1Email, passwordHash, role: "fan" },
    { name: "Priya", email: fan2Email, passwordHash, role: "fan" },
    { name: "Arjun", email: fan3Email, passwordHash, role: "fan" },
    { name: "Match Admin", email: adminEmail, passwordHash, role: "admin" },
  ]);

  const fan1Cookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan1._id)}`;
  const fan2Cookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan2._id)}`;
  const fan3Cookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan3._id)}`;
  const adminCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(admin._id)}`;

  await Match.insertMany([
    { ...DEMO_MATCH_TEMPLATE, matchId, title: "Community Test Match" },
    { ...DEMO_MATCH_TEMPLATE, matchId: otherMatchId, title: "Other Match" },
  ]);

  // Controllable mock moderation decision for API tests (no live AI calls).
  let nextModerationDecision = { allowed: true, statusCode: 200, category: "safe", reason: null };
  let fakeNow = 100000;
  const testLimiter = new ChatRateLimiter({
    maxMessages: 5,
    windowMs: 10000,
    now: () => fakeNow,
  });
  const rateLimitMiddleware = createChatRateLimitMiddleware({ limiter: testLimiter });
  const publishedEvents = [];

  const controller = createCommunityController({
    moderationService: {
      moderateMessage: async () => nextModerationDecision,
    },
    eventPublisher: (id, payload) => publishedEvents.push({ id, payload }),
  });

  const testApp = express();
  testApp.use(express.json());
  testApp.get("/api/matches/:id/chat", controller.getChatMessages);
  testApp.post(
    "/api/matches/:id/chat",
    authenticateToken,
    requireRole("fan"),
    rateLimitMiddleware,
    controller.postChatMessage,
  );
  testApp.post(
    "/api/matches/:id/predictions",
    authenticateToken,
    requireRole("fan"),
    controller.createPrediction,
  );
  testApp.get("/api/matches/:id/predictions/me", authenticateToken, controller.getMyPredictions);
  testApp.get("/api/matches/:id/leaderboard", controller.getLeaderboard);

  const server = testApp.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function req(path, { method = "GET", body, cookie } = {}) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (cookie) headers.cookie = cookie;
    return fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await Promise.all([
      Ball.deleteMany({ matchId: { $in: [matchId, otherMatchId] } }),
      ChatMessage.deleteMany({ matchId: { $in: [matchId, otherMatchId] } }),
      Prediction.deleteMany({ matchId: { $in: [matchId, otherMatchId] } }),
      Match.deleteMany({ matchId: { $in: [matchId, otherMatchId] } }),
      User.deleteMany({ email: { $in: createdEmails } }),
    ]);
    await mongoose.disconnect();
  });

  await t.test("chat auth, validation, persistence, history, moderation, and rate limits", async () => {
    // Unauthenticated & admin rejected
    assert.equal(
      (await req(`/api/matches/${matchId}/chat`, { method: "POST", body: { message: "hi" } })).status,
      401,
    );
    assert.equal(
      (
        await req(`/api/matches/${matchId}/chat`, {
          method: "POST",
          body: { message: "hi" },
          cookie: adminCookie,
        })
      ).status,
      403,
    );

    // Invalid/empty/missing match rejected (reset limiter afterward for clean count test)
    assert.equal(
      (
        await req(`/api/matches/${matchId}/chat`, {
          method: "POST",
          body: { message: "   " },
          cookie: fan1Cookie,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await req(`/api/matches/${matchId}/chat`, {
          method: "POST",
          body: { message: "x".repeat(501) },
          cookie: fan1Cookie,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await req(`/api/matches/nonexistent-match-99/chat`, {
          method: "POST",
          body: { message: "hello" },
          cookie: fan1Cookie,
        })
      ).status,
      404,
    );

    // Moderation 422 rejection does not persist message
    nextModerationDecision = {
      allowed: false,
      statusCode: 422,
      category: "abuse",
      reason: "Abusive content is not allowed.",
    };
    const modRejectRes = await req(`/api/matches/${matchId}/chat`, {
      method: "POST",
      body: { message: "bad words" },
      cookie: fan2Cookie,
    });
    assert.equal(modRejectRes.status, 422);
    assert.equal(await ChatMessage.countDocuments({ matchId }), 0);

    // Moderation outage (503) handled safely without saving
    nextModerationDecision = {
      allowed: false,
      statusCode: 503,
      category: "unavailable",
      reason: "Chat moderation is temporarily unavailable.",
    };
    const modFailRes = await req(`/api/matches/${matchId}/chat`, {
      method: "POST",
      body: { message: "nice ball" },
      cookie: fan2Cookie,
    });
    assert.equal(modFailRes.status, 503);
    assert.equal(await ChatMessage.countDocuments({ matchId }), 0);

    // Reset limiter and test 5 allowed -> 6th returns 429 for fan1, independent for fan2
    testLimiter.reset();
    nextModerationDecision = { allowed: true, statusCode: 200, category: "safe", reason: null };

    for (let i = 1; i <= 5; i++) {
      const okRes = await req(`/api/matches/${matchId}/chat`, {
        method: "POST",
        body: { message: `  Go India ${i}!  ` },
        cookie: fan1Cookie,
      });
      assert.equal(okRes.status, 201);
      const okBody = await okRes.json();
      assert.equal(okBody.message.message, `Go India ${i}!`);
      assert.equal(okBody.message.username, "Mohan");
    }

    const sixthRes = await req(`/api/matches/${matchId}/chat`, {
      method: "POST",
      body: { message: "Sixth message" },
      cookie: fan1Cookie,
    });
    assert.equal(sixthRes.status, 429);
    assert.equal(await ChatMessage.countDocuments({ matchId }), 5);

    fakeNow += 10001;
    const afterWindowRes = await req(`/api/matches/${matchId}/chat`, {
      method: "POST",
      body: { message: "Window expired" },
      cookie: fan1Cookie,
    });
    assert.equal(afterWindowRes.status, 201);
    assert.equal(await ChatMessage.countDocuments({ matchId }), 6);

    // Different user (fan2) is NOT rate-limited
    const fan2Res = await req(`/api/matches/${matchId}/chat`, {
      method: "POST",
      body: { message: "Great game!" },
      cookie: fan2Cookie,
    });
    assert.equal(fan2Res.status, 201);

    // History returns 6 approved messages chronologically
    const histRes = await req(`/api/matches/${matchId}/chat?limit=20`);
    const histBody = await histRes.json();
    assert.equal(histRes.status, 200);
    assert.equal(histBody.count, 7);
    assert.equal(histBody.messages[0].message, "Go India 1!");
    assert.equal(histBody.messages[5].message, "Window expired");
    assert.equal(histBody.messages[6].message, "Great game!");
    assert.equal(publishedEvents.filter((e) => e.payload.type === "chat_message").length, 7);
  });

  await t.test("predictions locking, concurrency, over scoring, and leaderboard", async () => {
    // Empty leaderboard initially
    const emptyLb = await (await req(`/api/matches/${matchId}/leaderboard`)).json();
    assert.equal(emptyLb.count, 0);
    assert.deepEqual(emptyLb.leaderboard, []);

    // Auth & role guards
    assert.equal(
      (
        await req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 1, over: 0, bucket: "6-10" },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 1, over: 0, bucket: "6-10" },
          cookie: adminCookie,
        })
      ).status,
      403,
    );
    // Invalid bucket
    assert.equal(
      (
        await req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 1, over: 0, bucket: "99+" },
          cookie: fan1Cookie,
        })
      ).status,
      400,
    );

    // Concurrent duplicate requests for fan1 on innings 1 over 0 -> only 1 succeeds!
    const concurrentRes = await Promise.all(
      Array.from({ length: 4 }, () =>
        req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 1, over: 0, bucket: "6-10" },
          cookie: fan1Cookie,
        }),
      ),
    );
    assert.equal(concurrentRes.filter((r) => r.status === 201).length, 1);
    assert.equal(concurrentRes.filter((r) => r.status === 409).length, 3);
    const concurrentBodies = await Promise.all(concurrentRes.map((response) => response.json()));
    assert.equal(
      concurrentBodies.filter((body) => body.code === "DUPLICATE_PREDICTION").length,
      3,
    );
    assert.equal(
      await Prediction.countDocuments({
        matchId,
        cycleNumber: 1,
        userId: fan1._id,
        innings: 1,
        over: 0,
      }),
      1,
    );

    const predictionIndexes = await Prediction.collection.indexes();
    assert.ok(
      predictionIndexes.some(
        (index) =>
          index.unique === true &&
          index.key.matchId === 1 &&
          index.key.cycleNumber === 1 &&
          index.key.userId === 1 &&
          index.key.innings === 1 &&
          index.key.over === 1,
      ),
      "MongoDB must enforce uniqueness across match, cycle, user, innings, and over",
    );

    // Re-submit an existing valid prediction while its over is still open.
    const duplicateRes = await req(`/api/matches/${matchId}/predictions`, {
      method: "POST",
      body: { innings: 1, over: 0, bucket: "6-10" },
      cookie: fan1Cookie,
    });
    assert.equal(duplicateRes.status, 409);
    assert.equal((await duplicateRes.json()).code, "DUPLICATE_PREDICTION");

    // Fan2 picks adjacent "0-5", Fan3 picks outer "11+"
    assert.equal(
      (
        await req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 1, over: 0, bucket: "0-5" },
          cookie: fan2Cookie,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 1, over: 0, bucket: "11+" },
          cookie: fan3Cookie,
        })
      ).status,
      201,
    );

    // Different innings allowed independently (innings 2 over 0)
    assert.equal(
      (
        await req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 2, over: 0, bucket: "0-5" },
          cookie: fan1Cookie,
        })
      ).status,
      201,
    );

    // First delivery (even a WIDE!) starts over 0 -> locks predictions for over 0
    await Ball.create({
      matchId,
      seq: 1,
      innings: 1,
      over: 0,
      ball: 1,
      batter: "Rohit Sharma",
      bowler: "Mitchell Starc",
      runs: 0,
      extras: 1,
      extraType: "wide",
      wicket: false,
      wicketType: null,
      legalDelivery: false,
      totalRuns: 1,
    });

    const lockedRes = await req(`/api/matches/${matchId}/predictions`, {
      method: "POST",
      body: { innings: 1, over: 0, bucket: "6-10" },
      cookie: fan2Cookie,
    });
    assert.equal(lockedRes.status, 409);
    assert.equal((await lockedRes.json()).code, "OVER_LOCKED");

    // Incomplete over (only 1 wide) must NOT be scored
    const incScore = await scoreCompletedOver(matchId, 1, 0);
    assert.equal(incScore.completed, false);
    assert.equal(incScore.scoredCount, 0);

    // Complete over 0 with 6 legal balls: total runs = 1(wd) + 1 + 4 + 0 + 0 + 1 + 0 = 7 ("6-10")
    await Ball.insertMany([
      { matchId, seq: 2, innings: 1, over: 0, ball: 1, batter: "Rohit", bowler: "Starc", runs: 1, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 1 },
      { matchId, seq: 3, innings: 1, over: 0, ball: 2, batter: "Jaiswal", bowler: "Starc", runs: 4, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 4 },
      { matchId, seq: 4, innings: 1, over: 0, ball: 3, batter: "Jaiswal", bowler: "Starc", runs: 0, extras: 0, extraType: "none", wicket: true, wicketType: "bowled", legalDelivery: true, totalRuns: 0 },
      { matchId, seq: 5, innings: 1, over: 0, ball: 4, batter: "Kohli", bowler: "Starc", runs: 0, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 0 },
      { matchId, seq: 6, innings: 1, over: 0, ball: 5, batter: "Kohli", bowler: "Starc", runs: 1, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 1 },
      { matchId, seq: 7, innings: 1, over: 0, ball: 6, batter: "Rohit", bowler: "Starc", runs: 0, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 0 },
    ]);

    const scored1 = await scoreCompletedOver(matchId, 1, 0);
    assert.equal(scored1.completed, true);
    assert.equal(scored1.totalRuns, 7);
    assert.equal(scored1.actualBucket, "6-10");
    assert.equal(scored1.scoredCount, 3);

    // Repeat scoring must be idempotent (0 newly scored, no double-awarding)
    const scored2 = await scoreCompletedOver(matchId, 1, 0);
    assert.equal(scored2.scoredCount, 0);

    // Also verify a 0-point outer-bucket prediction and tie-breaking via a 4th fan on over 1 ("0-5").
    const fan4Email = `c-fan4-${crypto.randomUUID()}@example.com`;
    createdEmails.push(fan4Email);
    const fan4 = await User.create({ name: "Zara", email: fan4Email, passwordHash, role: "fan" });
    const fan4Cookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan4._id)}`;
    assert.equal(
      (
        await req(`/api/matches/${matchId}/predictions`, {
          method: "POST",
          body: { innings: 1, over: 1, bucket: "11+" },
          cookie: fan4Cookie,
        })
      ).status,
      201,
    );
    await Ball.insertMany([
      { matchId, seq: 8, innings: 1, over: 1, ball: 1, batter: "Rohit", bowler: "Cummins", runs: 0, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 0 },
      { matchId, seq: 9, innings: 1, over: 1, ball: 2, batter: "Rohit", bowler: "Cummins", runs: 1, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 1 },
      { matchId, seq: 10, innings: 1, over: 1, ball: 3, batter: "Kohli", bowler: "Cummins", runs: 0, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 0 },
      { matchId, seq: 11, innings: 1, over: 1, ball: 4, batter: "Kohli", bowler: "Cummins", runs: 1, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 1 },
      { matchId, seq: 12, innings: 1, over: 1, ball: 5, batter: "Rohit", bowler: "Cummins", runs: 0, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 0 },
      { matchId, seq: 13, innings: 1, over: 1, ball: 6, batter: "Rohit", bowler: "Cummins", runs: 1, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 1 },
    ]);
    const over1Scored = await scoreCompletedOver(matchId, 1, 1);
    assert.equal(over1Scored.totalRuns, 3);
    assert.equal(over1Scored.actualBucket, "0-5");
    assert.equal(over1Scored.scoredCount, 1);

    // A later match cycle is an independent prediction scope for the same fan/over.
    await Match.updateOne({ matchId }, { $set: { cycleNumber: 2 } });
    const cycleTwoRes = await req(`/api/matches/${matchId}/predictions`, {
      method: "POST",
      body: { cycleNumber: 2, innings: 1, over: 0, bucket: "0-5" },
      cookie: fan1Cookie,
    });
    assert.equal(cycleTwoRes.status, 201);
    assert.equal((await cycleTwoRes.json()).prediction.cycleNumber, 2);
    assert.equal(
      await Prediction.countDocuments({
        matchId,
        userId: fan1._id,
        innings: 1,
        over: 0,
      }),
      2,
    );

    // Prediction on other match must not bleed into matchId leaderboard
    await Prediction.create({
      matchId: otherMatchId,
      userId: fan3._id,
      username: fan3.name,
      innings: 1,
      over: 0,
      bucket: "0-5",
      scored: true,
      pointsAwarded: 10,
      isExact: true,
    });

    const lbRes = await req(`/api/matches/${matchId}/leaderboard`);
    const lbBody = await lbRes.json();
    assert.equal(lbRes.status, 200);
    assert.equal(lbBody.leaderboard.length, 4);

    assert.equal(lbBody.leaderboard[0].username, "Mohan");
    assert.equal(lbBody.leaderboard[0].totalPoints, 10);
    assert.equal(lbBody.leaderboard[0].correctPredictions, 1);
    assert.equal(lbBody.leaderboard[0].rank, 1);

    // Arjun and Priya both scored 3 (both adjacent to 6-10); alphabetical tie-break puts Arjun before Priya.
    assert.equal(lbBody.leaderboard[1].username, "Arjun");
    assert.equal(lbBody.leaderboard[1].totalPoints, 3);
    assert.equal(lbBody.leaderboard[1].correctPredictions, 0);
    assert.equal(lbBody.leaderboard[1].rank, 2);

    assert.equal(lbBody.leaderboard[2].username, "Priya");
    assert.equal(lbBody.leaderboard[2].totalPoints, 3);
    assert.equal(lbBody.leaderboard[2].correctPredictions, 0);
    assert.equal(lbBody.leaderboard[2].rank, 3);

    // Zara predicted outer bucket 11+ when actual was 0-5 -> 0 points.
    assert.equal(lbBody.leaderboard[3].username, "Zara");
    assert.equal(lbBody.leaderboard[3].totalPoints, 0);
    assert.equal(lbBody.leaderboard[3].rank, 4);

    // Ensure no private fields leak
    for (const entry of lbBody.leaderboard) {
      assert.equal("email" in entry, false);
      assert.equal("passwordHash" in entry, false);
      assert.equal("role" in entry, false);
    }
  });
});
