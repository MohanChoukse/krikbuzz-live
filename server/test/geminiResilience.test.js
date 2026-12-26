require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const express = require("express");
const mongoose = require("mongoose");
const { WebSocket } = require("ws");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const { createAIController } = require("../src/controllers/aiController");
const { authenticateToken } = require("../src/middleware/auth");
const Ball = require("../src/models/Ball");
const Commentary = require("../src/models/Commentary");
const Match = require("../src/models/Match");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const { createAskMatchService } = require("../src/services/askMatchService");
const {
  calculateRetryDelayMs,
  createCommentaryService,
} = require("../src/services/commentaryService");
const {
  createGeminiClient,
  parseRetryAfterMs,
} = require("../src/services/geminiClient");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const { MatchSimulatorService } = require("../src/services/simulatorService");
const { MatchWebSocketService } = require("../src/services/websocketService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

test("Gemini Retry-After parsing, exponential backoff with jitter, and cooldown", async () => {
  // HTTP Retry-After header (seconds)
  assert.equal(
    parseRetryAfterMs({ headers: new Map([["retry-after", "12"]]) }, null),
    12000,
  );
  assert.equal(
    parseRetryAfterMs({ headers: new Map([["retry-after", "77760"]]) }, null),
    77760000,
  );
  // HTTP Retry-After header (HTTP-date)
  const now = Date.UTC(2026, 11, 24, 10, 0, 0);
  const futureDate = new Date(now + 25000).toUTCString();
  assert.equal(
    parseRetryAfterMs({ headers: new Map([["retry-after", futureDate]]) }, null, now),
    25000,
  );
  // Google RetryInfo detail
  assert.equal(
    parseRetryAfterMs(
      { headers: new Map() },
      {
        error: {
          details: [
            { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "44s" },
          ],
        },
      },
    ),
    44000,
  );
  // Message fallback
  assert.equal(
    parseRetryAfterMs(
      { headers: new Map() },
      { error: { message: "Please retry in 18.5s." } },
    ),
    18500,
  );

  // Backoff with jitter respects retryAfterMs when provided
  assert.equal(
    calculateRetryDelayMs({
      attemptNumber: 1,
      retryAfterMs: 12000,
      jitterMs: 500,
      random: () => 0.5,
    }),
    12250,
  );
  assert.equal(
    calculateRetryDelayMs({
      attemptNumber: 2,
      retryDelaysMs: [5000, 15000, 30000],
      jitterMs: 1000,
      random: () => 0.2,
    }),
    15200,
  );

  // Cooldown prevents retry storms and recovers once cooldown expires
  let fakeNow = 100000;
  let fetchCalls = 0;
  let shouldRateLimit = true;
  const localCooldown = new Map();

  const client = createGeminiClient({
    getApiKey: () => "fake-key",
    cooldownStore: localCooldown,
    now: () => fakeNow,
    fetchImpl: async () => {
      fetchCalls += 1;
      if (shouldRateLimit) {
        return {
          ok: false,
          status: 429,
          headers: new Map([["retry-after", "20"]]),
          json: async () => ({
            error: { status: "RESOURCE_EXHAUSTED", message: "Quota limit 15 RPM." },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: "Recovered OK" }] } }],
        }),
      };
    },
    logger: { error: () => {} },
  });

  const first429 = await client.generateText({ prompt: "ball 1" });
  assert.equal(first429.ok, false);
  assert.equal(first429.statusCode, 429);
  assert.equal(first429.errorCode, "rate_limited");
  assert.equal(first429.retryAfterSeconds, 20);
  assert.equal(fetchCalls, 1);

  // Second call during cooldown short-circuits locally (no network hit!)
  fakeNow += 5000;
  const duringCooldown = await client.generateText({ prompt: "ball 2" });
  assert.equal(duringCooldown.ok, false);
  assert.equal(duringCooldown.statusCode, 429);
  assert.equal(duringCooldown.cooldownActive, true);
  assert.equal(duringCooldown.retryAfterSeconds, 15);
  assert.equal(fetchCalls, 1);

  // After cooldown expires and provider recovers -> succeeds cleanly!
  fakeNow += 16000;
  shouldRateLimit = false;
  const recovered = await client.generateText({ prompt: "ball 3" });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.text, "Recovered OK");
  assert.equal(fetchCalls, 2);
});

test("live simulator and WS deliver balls during Gemini 429 outage; commentary recovers and Ask Match returns 429", async (t) => {
  await connectDB();
  await Promise.all([Ball.init(), Commentary.init(), Match.init(), SequenceCounter.init(), User.init()]);

  const matchId = `rl429-${crypto.randomUUID().slice(0, 8)}`;
  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fanEmail = `rl-fan-${crypto.randomUUID()}@example.com`;
  const fan = await User.create({ name: "RL Fan", email: fanEmail, passwordHash, role: "fan" });
  const fanCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan._id)}`;

  await Match.create({ ...DEMO_MATCH_TEMPLATE, matchId, title: "India vs Australia 429 Test" });

  const httpServer = http.createServer(app);
  const wsService = new MatchWebSocketService();
  wsService.attach(httpServer);

  // Also mount Ask Match endpoint with a rate-limited Gemini client
  const cooldownMap = new Map();
  const rlAskClient = createGeminiClient({
    getApiKey: () => "fake-key",
    cooldownStore: cooldownMap,
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      headers: new Map([["retry-after", "30"]]),
      json: async () => ({
        error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" },
      }),
    }),
    logger: { error: () => {} },
  });
  const askController = createAIController({
    askMatchService: createAskMatchService({ geminiClient: rlAskClient }),
  });
  const askApp = express();
  askApp.use(express.json());
  askApp.post("/api/matches/:id/ask", authenticateToken, askController.askMatch);
  const askServer = askApp.listen(0, "127.0.0.1");
  await Promise.all([
    new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve)),
    askServer.listening
      ? Promise.resolve()
      : new Promise((resolve) => askServer.once("listening", resolve)),
  ]);

  t.after(async () => {
    await new Promise((resolve) => askServer.close(resolve));
    await wsService.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await Promise.all([
      Ball.deleteMany({ matchId }),
      Commentary.deleteMany({ matchId }),
      Match.deleteOne({ matchId }),
      SequenceCounter.deleteOne({ _id: getCounterKey(matchId) }),
      User.deleteOne({ email: fanEmail }),
    ]);
    await mongoose.disconnect();
  });

  // 1. Live simulator + WS continue unaffected while commentary hits repeated 429s
  let callsBall1 = 0;
  let callsBall2 = 0;
  const commentaryEvents = [];
  const commentarySvc = createCommentaryService({
    geminiClient: {
      generateText: async ({ prompt }) => {
        if (prompt.includes('"overBall":"0.1"')) {
          callsBall1 += 1;
          return {
            ok: false,
            statusCode: 429,
            errorCode: "rate_limited",
            retryable: true,
            retryAfterMs: 25,
            retryAfterSeconds: 1,
            message: "AI service is busy.",
          };
        }
        callsBall2 += 1;
        if (callsBall2 === 1) {
          return {
            ok: false,
            statusCode: 429,
            errorCode: "rate_limited",
            retryable: true,
            retryAfterMs: 25,
            retryAfterSeconds: 1,
            message: "AI service is busy.",
          };
        }
        return { ok: true, text: "Recovered commentary after transient 429!" };
      },
    },
    eventPublisher: (id, payload) => {
      commentaryEvents.push(payload);
      wsService.publishEvent(id, payload);
    },
    maxAttempts: 2,
    minIntervalMs: 0,
    jitterMs: 0,
    retryDelaysMs: [20, 40],
    matchIdScope: matchId,
    logger: { error: () => {} },
  });
  await commentarySvc.start({ recover: false });

  const sim = new MatchSimulatorService();
  sim.setOnBallPersisted(({ ball, match }) => {
    wsService.publishBall(ball, match);
    return commentarySvc.enqueueBall({ ball, match });
  });

  const wsMsgs = [];
  const ws = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}/ws?matchId=${matchId}&since=0`);
  ws.on("message", (d) => wsMsgs.push(JSON.parse(d.toString())));
  t.after(() => {
    try { ws.terminate(); } catch {}
    askServer.closeAllConnections?.();
    httpServer.closeAllConnections?.();
  });
  await new Promise((resolve) => ws.once("open", resolve));
  await new Promise((resolve) => setTimeout(resolve, 100));

  const b1 = await sim.step(matchId, {
    outcomeGenerator: () => ({ runs: 4, extras: 0, extraType: "none", wicket: false }),
  });
  const b2 = await sim.step(matchId, {
    outcomeGenerator: () => ({ runs: 1, extras: 0, extraType: "none", wicket: false }),
  });
  assert.equal(b1.ball.seq, 1);
  assert.equal(b2.ball.seq, 2);

  await commentarySvc.waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // WS received BOTH live ball events immediately despite Gemini 429s!
  assert.deepEqual(
    wsMsgs.filter((m) => m.type === "ball").map((m) => m.seq),
    [1, 2],
  );
  // Ball 1 exhausted its bounded retry budget and remains pending for operator recovery.
  assert.equal(callsBall1, 2);
  const c1 = await Commentary.findOne({ matchId, seq: 1 }).lean();
  assert.equal(c1.status, "pending");
  assert.equal(c1.errorCode, "rate_limited");
  assert.equal(c1.text, "");

  // Ball 2 recovered on retry 2 and completed!
  assert.equal(callsBall2, 2);
  const c2 = await Commentary.findOne({ matchId, seq: 2 }).lean();
  assert.equal(c2.status, "completed");
  assert.equal(c2.text, "Recovered commentary after transient 429!");

  // 2. Ask Match returns HTTP 429 with Retry-After header when rate-limited
  const askRes = await fetch(
    `http://127.0.0.1:${askServer.address().port}/api/matches/${matchId}/ask`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie: fanCookie },
      body: JSON.stringify({ question: "Describe the momentum of the current innings." }),
    },
  );
  const askBody = await askRes.json();
  assert.equal(askRes.status, 429);
  assert.equal(askRes.headers.get("retry-after"), "30");
  assert.equal(askBody.code, "rate_limited");
  assert.equal(askBody.cooldownSource, "provider");
  assert.equal(askBody.quotaCategory, "rate_limit_unknown");
  assert.match(askBody.message, /try again/i);

  ws.close();
  await commentarySvc.shutdown();
});
