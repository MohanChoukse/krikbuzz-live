require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { after, before, test } = require("node:test");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const Ball = require("../src/models/Ball");
const Match = require("../src/models/Match");
const SequenceCounter = require("../src/models/SequenceCounter");
const { getCounterKey, syncSequenceFloor } = require("../src/models/SequenceCounter");
const User = require("../src/models/User");
const {
  DEMO_MATCH_ID,
  DEMO_MATCH_TEMPLATE,
  createBallWithNextSeq,
  ensureDemoMatch,
  generateAndPersistNextBall,
} = require("../src/services/matchService");
const { MatchSimulatorService } = require("../src/services/simulatorService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

let server;
let baseUrl;
let testMatchId;
let concurrentMatchId;
let fanUser;
let adminUser;
let fanCookie;
let adminCookie;
const createdEmails = [];

before(async () => {
  await connectDB();
  await Promise.all([Ball.init(), Match.init(), SequenceCounter.init()]);

  testMatchId = `test-match-${crypto.randomUUID().slice(0, 8)}`;
  concurrentMatchId = `test-conc-${crypto.randomUUID().slice(0, 8)}`;

  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fanEmail = `fan-${crypto.randomUUID()}@example.com`;
  const adminEmail = `admin-${crypto.randomUUID()}@example.com`;
  createdEmails.push(fanEmail, adminEmail);

  fanUser = await User.create({
    name: "Test Fan",
    email: fanEmail,
    passwordHash,
    role: "fan",
  });
  adminUser = await User.create({
    name: "Test Admin",
    email: adminEmail,
    passwordHash,
    role: "admin",
  });

  fanCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(fanUser._id)}`;
  adminCookie = `${AUTH_COOKIE_NAME}=${createAuthToken(adminUser._id)}`;

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  const matchIds = [testMatchId, concurrentMatchId].filter(Boolean);
  for (const id of matchIds) {
    await Ball.deleteMany({ matchId: id });
    await Match.deleteOne({ matchId: id });
    await SequenceCounter.deleteOne({ _id: getCounterKey(id) });
  }

  if (createdEmails.length > 0) {
    await User.deleteMany({ email: { $in: createdEmails } });
  }

  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  await mongoose.disconnect();
});

async function apiFetch(path, { method = "GET", body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (cookie) {
    headers.cookie = cookie;
  }

  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("demo match initialization is idempotent and preserves state", async () => {
  const first = await ensureDemoMatch();
  const second = await ensureDemoMatch();
  const demoCount = await Match.countDocuments({ matchId: DEMO_MATCH_ID });

  assert.equal(demoCount, 1);
  assert.equal(first.matchId, "demo");
  assert.equal(second.matchId, "demo");
  assert.equal(second._id.toString(), first._id.toString());
  assert.equal(second.teams.home.name, "India");
  assert.equal(second.teams.away.name, "Australia");
  assert.ok(second.createdAt);
  assert.ok(second.updatedAt);
});

test("ball sequence safety, uniqueness, restart floor, and concurrency", async (t) => {
  await Match.create({
    ...DEMO_MATCH_TEMPLATE,
    matchId: testMatchId,
    title: "Test India vs Australia",
  });

  await t.test("first ball receives sequence 1 and subsequent balls increase monotonically", async () => {
    const b1 = await createBallWithNextSeq(testMatchId, {
      innings: 1,
      over: 0,
      ball: 1,
      batter: "Rohit Sharma",
      bowler: "Mitchell Starc",
      runs: 1,
    });
    const b2 = await createBallWithNextSeq(testMatchId, {
      innings: 1,
      over: 0,
      ball: 2,
      batter: "Yashasvi Jaiswal",
      bowler: "Mitchell Starc",
      runs: 4,
    });

    assert.equal(b1.seq, 1);
    assert.equal(b2.seq, 2);
  });

  await t.test("duplicate (matchId, seq) is rejected by unique compound index", async () => {
    await assert.rejects(
      Ball.create({
        matchId: testMatchId,
        seq: 1,
        innings: 1,
        over: 0,
        ball: 1,
        batter: "Rohit Sharma",
        bowler: "Mitchell Starc",
        runs: 0,
        extras: 0,
        extraType: "none",
        wicket: false,
        wicketType: null,
        legalDelivery: true,
        totalRuns: 0,
      }),
      (err) => err && err.code === 11000,
    );
  });

  await t.test("syncSequenceFloor preserves existing counter after restart", async () => {
    await syncSequenceFloor(testMatchId, 0);
    const b3 = await createBallWithNextSeq(testMatchId, {
      innings: 1,
      over: 0,
      ball: 3,
      batter: "Yashasvi Jaiswal",
      bowler: "Mitchell Starc",
      runs: 0,
      extras: 1,
      extraType: "wide",
    });
    assert.equal(b3.seq, 3);
    assert.equal(b3.legalDelivery, false);
  });

  await t.test("concurrent sequence allocation creates no duplicates", async () => {
    await Match.create({
      ...DEMO_MATCH_TEMPLATE,
      matchId: concurrentMatchId,
      title: "Concurrent Test Match",
    });

    const writers = Array.from({ length: 12 }, (_, idx) =>
      createBallWithNextSeq(concurrentMatchId, {
        innings: 1,
        over: Math.floor(idx / 6),
        ball: (idx % 6) + 1,
        batter: "Virat Kohli",
        bowler: "Pat Cummins",
        runs: idx % 5,
      }),
    );

    const created = await Promise.all(writers);
    const seqs = created.map((b) => b.seq).sort((a, b) => a - b);
    assert.deepEqual(
      seqs,
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
  });
});

test("match simulator service handles determinism, single-loop guard, and errors", async () => {
  const sim = new MatchSimulatorService();
  const outcomes = [
    { runs: 4, extras: 0, extraType: "none", wicket: false },
    { runs: 0, extras: 1, extraType: "wide", wicket: false },
    { runs: 0, extras: 0, extraType: "none", wicket: true, wicketType: "bowled" },
  ];
  let idx = 0;

  const firstResult = await generateAndPersistNextBall(
    testMatchId,
    () => outcomes[idx++ % outcomes.length],
  );
  assert.equal(firstResult.ball.seq, 4);
  assert.equal(firstResult.ball.runs, 4);
  assert.equal(firstResult.match.score, 10); // 1 + 4 + 1(wd) + 4 = 10

  const status1 = sim.start(testMatchId, {
    intervalMs: 60000,
    outcomeGenerator: () => outcomes[idx++ % outcomes.length],
  });
  const status2 = sim.start(testMatchId, { intervalMs: 500 });
  assert.equal(status1.running, true);
  assert.equal(status2.running, true);
  assert.equal(status2.intervalMs, 60000); // Did not spawn duplicate loop or overwrite interval

  const errorsLogged = [];
  const brokenSim = new MatchSimulatorService();
  const missingMatchId = `missing-${crypto.randomUUID().slice(0, 6)}`;
  const entry = brokenSim.getOrCreateEntry(missingMatchId);
  entry.running = true;
  entry.logger = { error: (msg) => errorsLogged.push(msg) };
  await brokenSim.runSingleTick(missingMatchId, entry);
  assert.equal(entry.consecutiveErrors, 1);
  assert.equal(entry.running, true); // Simulator did not silently die
  assert.equal(errorsLogged.length, 1);

  sim.stopAll();
  brokenSim.stopAll();
});

test("match REST APIs, pagination, filtering, and admin auth", async (t) => {
  // Seed additional balls on testMatchId up to seq 15
  for (let i = 0; i < 11; i++) {
    await generateAndPersistNextBall(testMatchId, () => ({
      runs: i % 2 === 0 ? 1 : 2,
      extras: 0,
      extraType: "none",
      wicket: false,
    }));
  }

  await t.test("GET /api/health continues to work", async () => {
    const res = await apiFetch("/api/health");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  });

  await t.test("GET /api/matches returns available matches including demo", async () => {
    const res = await apiFetch("/api/matches");
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.ok(body.matches.some((m) => m.matchId === "demo"));
  });

  await t.test("GET /api/matches/demo returns demo match with calculated score", async () => {
    const res = await apiFetch("/api/matches/demo");
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.match.matchId, "demo");
    assert.equal(body.match.teams.home.name, "India");
    assert.equal(body.match.teams.away.name, "Australia");
    assert.equal(typeof body.match.score, "number");
    assert.equal(typeof body.match.currentRunRate, "number");
    assert.equal(typeof body.match.currentOver, "string");
  });

  await t.test("GET /api/matches/:id rejects invalid IDs and missing matches", async () => {
    const badRes = await apiFetch("/api/matches/invalid$id!");
    assert.equal(badRes.status, 400);

    const missingRes = await apiFetch("/api/matches/does-not-exist-123");
    assert.equal(missingRes.status, 404);
  });

  await t.test("GET /api/matches/:id/balls supports ascending order, since filter, and pagination", async () => {
    const allRes = await apiFetch(`/api/matches/${testMatchId}/balls?limit=50`);
    const allBody = await allRes.json();
    assert.equal(allRes.status, 200);
    assert.equal(allBody.count, 15);
    assert.equal(allBody.hasMore, false);
    assert.equal(allBody.balls[0].seq, 1);
    assert.equal(allBody.balls[14].seq, 15);

    const sinceRes = await apiFetch(
      `/api/matches/${testMatchId}/balls?since=10&limit=3`,
    );
    const sinceBody = await sinceRes.json();
    assert.equal(sinceRes.status, 200);
    assert.deepEqual(
      sinceBody.balls.map((b) => b.seq),
      [11, 12, 13],
    );
    assert.equal(sinceBody.hasMore, true);
  });

  await t.test("GET /api/matches/:id/balls rejects invalid query params", async () => {
    assert.equal(
      (await apiFetch(`/api/matches/${testMatchId}/balls?since=-1`)).status,
      400,
    );
    assert.equal(
      (await apiFetch(`/api/matches/${testMatchId}/balls?since=abc`)).status,
      400,
    );
    assert.equal(
      (await apiFetch(`/api/matches/${testMatchId}/balls?limit=0`)).status,
      400,
    );
    assert.equal(
      (await apiFetch(`/api/matches/${testMatchId}/balls?limit=999`)).status,
      400,
    );
  });

  await t.test("POST /api/matches/:id/simulate rejects unauthenticated and fan users", async () => {
    const unauthRes = await apiFetch(`/api/matches/${testMatchId}/simulate`, {
      method: "POST",
      body: { action: "step" },
    });
    assert.equal(unauthRes.status, 401);

    const fanRes = await apiFetch(`/api/matches/${testMatchId}/simulate`, {
      method: "POST",
      body: { action: "step" },
      cookie: fanCookie,
    });
    assert.equal(fanRes.status, 403);
  });

  await t.test("POST /api/matches/:id/simulate allows admin and rejects invalid actions", async () => {
    const badActionRes = await apiFetch(`/api/matches/${testMatchId}/simulate`, {
      method: "POST",
      body: { action: "explode" },
      cookie: adminCookie,
    });
    assert.equal(badActionRes.status, 400);

    const stepRes = await apiFetch(`/api/matches/${testMatchId}/simulate`, {
      method: "POST",
      body: { action: "step" },
      cookie: adminCookie,
    });
    const stepBody = await stepRes.json();
    assert.equal(stepRes.status, 200);
    assert.equal(stepBody.success, true);
    assert.equal(stepBody.ball.seq, 16);
    assert.equal(stepBody.match.lastSeq, 16);

    const statusRes = await apiFetch(`/api/matches/${testMatchId}/simulate`, {
      method: "POST",
      body: { action: "status" },
      cookie: adminCookie,
    });
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).action, "status");
  });
});
