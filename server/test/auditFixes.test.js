require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const express = require("express");
const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const { createCommunityController } = require("../src/controllers/communityController");
const { authenticateToken, requireRole } = require("../src/middleware/auth");
const Ball = require("../src/models/Ball");
const ChatMessage = require("../src/models/ChatMessage");
const Commentary = require("../src/models/Commentary");
const Match = require("../src/models/Match");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const { createAskMatchService } = require("../src/services/askMatchService");
const { createCommentaryService } = require("../src/services/commentaryService");
const {
  DEMO_MATCH_TEMPLATE,
  generateAndPersistNextBall,
} = require("../src/services/matchService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

test("Audit fixes: Ask Match freshness/cache invalidation, Commentary no-stuck, and Chat messageType integrity", async (t) => {
  await connectDB();
  await Promise.all([
    Ball.init(),
    ChatMessage.init(),
    Commentary.init(),
    Match.init(),
    SequenceCounter.init(),
    User.init(),
  ]);

  const matchId = `audit-${crypto.randomUUID().slice(0, 8)}`;
  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fanEmail = `audit-fan-${crypto.randomUUID()}@example.com`;
  const fan = await User.create({
    name: "Audit Fan",
    email: fanEmail,
    passwordHash,
    role: "fan",
  });
  const fanCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan._id)}`;

  await Match.create({
    ...DEMO_MATCH_TEMPLATE,
    matchId,
    title: "Audit Freshness Match",
    cycleNumber: 1,
    currentInnings: 1,
  });

  t.after(async () => {
    await Promise.all([
      Ball.deleteMany({ matchId }),
      ChatMessage.deleteMany({ matchId }),
      Commentary.deleteMany({ matchId }),
      Match.deleteOne({ matchId }),
      SequenceCounter.deleteOne({ _id: getCounterKey(matchId) }),
      User.deleteOne({ email: fanEmail }),
    ]);
    await mongoose.disconnect();
  });

  // 1. Ask Match returns fresh data after new balls arrive & invalidates cache on seq change
  let aiCallCount = 0;
  let lastPromptStats = null;
  const askSvc = createAskMatchService({
    cacheTtlMs: 60000,
    aiClient: {
      async generateText({ prompt }) {
        aiCallCount += 1;
        const jsonLine = prompt.split("\n")[1];
        lastPromptStats = JSON.parse(jsonLine);
        return {
          ok: true,
          text: `Momentum update: ${lastPromptStats.score}/${lastPromptStats.wickets} in ${lastPromptStats.overs} overs.`,
        };
      },
    },
  });

  await generateAndPersistNextBall(matchId, () => ({ runs: 4, extras: 0, extraType: "none", wicket: false }));
  const q1 = await askSvc.answerQuestion({ matchId, question: "Describe the momentum so far." });
  assert.equal(q1.cached, false);
  assert.match(q1.answer, /4\/0 in 0\.1 overs/);
  assert.equal(aiCallCount, 1);

  // Same question at same seq hits cache
  const q1Cached = await askSvc.answerQuestion({ matchId, question: "Describe the momentum so far." });
  assert.equal(q1Cached.cached, true);
  assert.equal(aiCallCount, 1);

  // Persist a new ball (6 runs -> 10/0 in 0.2 ov): cache MUST invalidate immediately!
  await generateAndPersistNextBall(matchId, () => ({ runs: 6, extras: 0, extraType: "none", wicket: false }));
  const q2 = await askSvc.answerQuestion({ matchId, question: "Describe the momentum so far." });
  assert.equal(q2.cached, false);
  assert.match(q2.answer, /10\/0 in 0\.2 overs/);
  assert.equal(aiCallCount, 2);
  assert.equal(lastPromptStats.lastSeq, 2);

  // Deterministic scorecard shortcut also reflects latest score immediately
  const detScore = await askSvc.answerQuestion({ matchId, question: "What is the current score?" });
  assert.equal(detScore.source, "deterministic");
  assert.match(detScore.answer, /10\/0 in 0\.2 overs/);

  // 2. Commentary job throwing an error never stays stuck in "processing"
  const commSvc = createCommentaryService({
    aiClient: {
      async generateText() {
        throw new Error("Simulated worker crash");
      },
    },
    eventPublisher: () => {},
    enableRuleBasedFallback: true,
    maxAttempts: 1,
    minIntervalMs: 0,
    matchIdScope: matchId,
    logger: { error() {} },
  });
  await commSvc.start({ recover: false });
  const latestBall = await Ball.findOne({ matchId, seq: 2 }).lean();
  await commSvc.enqueueBall({
    ball: { ...latestBall, id: latestBall._id.toString() },
    match: { battingTeam: "India", score: 10, wickets: 0, currentOver: "0.2" },
  });
  await commSvc.waitForIdle(2000);
  await commSvc.shutdown();

  const stuckCheck = await Commentary.findOne({ matchId, seq: 2 }).lean();
  assert.equal(stuckCheck.status, "failed");
  assert.equal(stuckCheck.isFallback, true);
  assert.match(stuckCheck.fallbackText, /^\[Rule-based\]/);

  // 3. Fan Chat forces messageType: "user" and derives sender strictly from JWT
  const controller = createCommunityController({
    moderationService: {
      moderateMessage: async () => ({ allowed: true, statusCode: 200, category: "safe", reason: null }),
    },
    eventPublisher: () => {},
  });
  const testApp = express();
  testApp.use(express.json());
  testApp.post("/api/matches/:id/chat", authenticateToken, requireRole("fan"), controller.postChatMessage);
  const server = testApp.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const chatRes = await fetch(`http://127.0.0.1:${server.address().port}/api/matches/${matchId}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: fanCookie },
      body: JSON.stringify({
        message: "Great batting!",
        messageType: "system", // Spoof attempt must be ignored!
        username: "Fake Admin", // Spoof attempt must be ignored!
      }),
    });
    assert.equal(chatRes.status, 201);
    const chatBody = await chatRes.json();
    assert.equal(chatBody.message.username, "Audit Fan");
    assert.equal(chatBody.message.messageType, "user");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
