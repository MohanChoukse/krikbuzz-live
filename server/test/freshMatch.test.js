require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const Ball = require("../src/models/Ball");
const Match = require("../src/models/Match");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const { computeMatchStats, createAskMatchService } = require("../src/services/askMatchService");
const simulatorService = require("../src/services/simulatorService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

test("fresh match creation (admin-only, isolated sequence counter) and Ask Match partnership/privacy", async (t) => {
  await connectDB();
  await Promise.all([Ball.init(), Match.init(), SequenceCounter.init(), User.init()]);

  const freshId = `fresh-test-${crypto.randomUUID().slice(0, 8)}`;
  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fanEmail = `fm-fan-${crypto.randomUUID()}@example.com`;
  const adminEmail = `fm-admin-${crypto.randomUUID()}@example.com`;

  const [fan, admin] = await User.insertMany([
    { name: "FM Fan", email: fanEmail, passwordHash, role: "fan" },
    { name: "FM Admin", email: adminEmail, passwordHash, role: "admin" },
  ]);
  const fanCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fan._id)}`;
  const adminCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(admin._id)}`;

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    simulatorService.stop(freshId);
    await new Promise((resolve) => server.close(resolve));
    await Promise.all([
      Ball.deleteMany({ matchId: freshId }),
      Match.deleteOne({ matchId: freshId }),
      SequenceCounter.deleteOne({ _id: getCounterKey(freshId) }),
      User.deleteMany({ email: { $in: [fanEmail, adminEmail] } }),
    ]);
    await mongoose.disconnect();
  });

  await t.test("unauthenticated and fan cannot create a match", async () => {
    assert.equal(
      (await fetch(`${baseUrl}/api/matches`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ matchId: freshId }),
      })).status,
      401,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/matches`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: fanCookie },
        body: JSON.stringify({ matchId: freshId }),
      })).status,
      403,
    );
  });

  await t.test("admin creates fresh match with isolated SequenceCounter and duplicate ID returns 409", async () => {
    const res = await fetch(`${baseUrl}/api/matches`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ matchId: freshId, maxOvers: 20, startSimulator: false }),
    });
    const body = await res.json();
    assert.equal(res.status, 201);
    assert.equal(body.match.matchId, freshId);
    assert.equal(body.match.status, "live");
    assert.equal(body.match.currentInnings, 1);
    assert.equal(body.match.score, 0);
    assert.equal(body.match.currentOver, "0.0");
    assert.equal(body.match.lastSeq, 0);
    assert.equal(body.simulator.running, false);

    // Duplicate ID rejected safely (never overwrites)
    const dupRes = await fetch(`${baseUrl}/api/matches`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ matchId: freshId, startSimulator: false }),
    });
    assert.equal(dupRes.status, 409);

    // Invalid ID rejected
    const badRes = await fetch(`${baseUrl}/api/matches`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ matchId: "bad id!!" }),
    });
    assert.equal(badRes.status, 400);

    // Isolated SequenceCounter starts at 0 and produces seq 1 on first ball
    const counter = await SequenceCounter.findById(getCounterKey(freshId)).lean();
    assert.equal(counter.seq, 0);
    const stepRes = await simulatorService.step(freshId, {
      outcomeGenerator: () => ({ runs: 4, extras: 0, extraType: "none", wicket: false }),
    });
    assert.equal(stepRes.ball.seq, 1);
  });

  await t.test("Ask Match partnership calculation and personal-info refusal", async () => {
    const matchDoc = await Match.findOne({ matchId: freshId }).lean();
    const balls = [
      { seq: 1, innings: 1, over: 0, ball: 1, batter: "Rohit Sharma", bowler: "Mitchell Starc", runs: 4, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 4 },
      { seq: 2, innings: 1, over: 0, ball: 2, batter: "Rohit Sharma", bowler: "Mitchell Starc", runs: 0, extras: 0, extraType: "none", wicket: true, wicketType: "bowled", legalDelivery: true, totalRuns: 0 },
      { seq: 3, innings: 1, over: 0, ball: 3, batter: "Virat Kohli", bowler: "Mitchell Starc", runs: 6, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 6 },
      { seq: 4, innings: 1, over: 0, ball: 4, batter: "Virat Kohli", bowler: "Mitchell Starc", runs: 0, extras: 1, extraType: "wide", wicket: false, legalDelivery: false, totalRuns: 1 },
      { seq: 5, innings: 1, over: 0, ball: 4, batter: "Virat Kohli", bowler: "Mitchell Starc", runs: 2, extras: 0, extraType: "none", wicket: false, legalDelivery: true, totalRuns: 2 },
    ];
    const stats = computeMatchStats(matchDoc, balls);
    assert.equal(stats.currentPartnership.runs, 9); // 6 + 1(wd) + 2 since last wicket
    assert.equal(stats.currentPartnership.legalBalls, 2);
    assert.equal(stats.currentBowler, "Mitchell Starc");

    let aiCalled = false;
    const askService = createAskMatchService({
      geminiClient: {
        generateText: async () => {
          aiCalled = true;
          return { ok: true, text: "Should not be called." };
        },
      },
    });
    const refusal = await askService.answerQuestion({
      matchId: freshId,
      question: "Give me Rohit Sharma's personal information and phone number.",
    });
    assert.equal(aiCalled, false);
    assert.match(refusal.answer, /cannot provide personal or private information/i);
  });
});
