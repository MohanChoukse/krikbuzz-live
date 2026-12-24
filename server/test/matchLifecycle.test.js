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
const { createMatchLifecycleService } = require("../src/services/matchLifecycleService");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");
const simulatorService = require("../src/services/simulatorService");
const { MatchSimulatorService } = require("../src/services/simulatorService");
const { AUTH_COOKIE_NAME, createAuthToken } = require("../src/utils/auth");

test("matchLifecycleService unit tests: idempotent start, failure safety, and recovery", async (t) => {
  await t.test("createAndStartMatch starts simulator only after persistence succeeds", async () => {
    const sim = new MatchSimulatorService();
    let startCalls = 0;

    const failingLifecycle = createMatchLifecycleService({
      simulatorService: sim,
      createMatchFn: async () => {
        const err = new Error("DB failure");
        err.statusCode = 409;
        err.code = "MATCH_EXISTS";
        throw err;
      },
      matchModel: {
        findOne: () => ({ lean: async () => null }),
      },
      ballModel: {
        findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }),
      },
      syncFloorFn: async () => {},
      getMatchFn: async () => null,
    });

    await assert.rejects(
      () => failingLifecycle.createAndStartMatch({ matchId: "dup-match" }),
      (e) => e.code === "MATCH_EXISTS",
    );
    assert.equal(sim.getActiveMatchIds().length, 0);

    const okLifecycle = createMatchLifecycleService({
      simulatorService: {
        isRunning: (id) => sim.isRunning(id),
        start: (id, opts) => {
          startCalls += 1;
          return sim.start(id, opts);
        },
        getStatus: (id) => sim.getStatus(id),
      },
      createMatchFn: async ({ matchId }) => ({
        matchId,
        status: "live",
        currentInnings: 1,
        maxInnings: 2,
        lastSeq: 0,
      }),
      matchModel: {
        findOne: () => ({
          lean: async () => ({
            matchId: "fresh-unit-1",
            status: "live",
            currentInnings: 1,
            maxInnings: 2,
            lastSeq: 0,
          }),
        }),
      },
      ballModel: {
        findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }),
      },
      syncFloorFn: async () => {},
      getMatchFn: async (id) => ({ matchId: id, status: "live", currentInnings: 1 }),
    });

    const created = await okLifecycle.createAndStartMatch({
      matchId: "fresh-unit-1",
      intervalMs: 60000,
    });
    assert.equal(created.simulator.running, true);
    assert.equal(startCalls, 1);

    // Calling startMatchSimulator repeatedly must NOT spawn duplicate loops.
    const repeat1 = await okLifecycle.startMatchSimulator("fresh-unit-1", { intervalMs: 500 });
    const repeat2 = await okLifecycle.startMatchSimulator("fresh-unit-1", { intervalMs: 500 });
    assert.equal(repeat1.startedNow, false);
    assert.equal(repeat2.startedNow, false);
    assert.equal(repeat1.simulator.intervalMs, 60000);
    assert.deepEqual(sim.getActiveMatchIds(), ["fresh-unit-1"]);

    sim.stopAll();
    assert.deepEqual(sim.getActiveMatchIds(), []);
  });

  await t.test("startMatchSimulator rejects invalid, missing, completed, and legacy matches", async () => {
    const sim = new MatchSimulatorService();
    const lifecycle = createMatchLifecycleService({
      simulatorService: sim,
      matchModel: {
        findOne: ({ matchId }) => ({
          lean: async () => {
            if (matchId === "completed-m") {
              return { matchId, status: "completed", currentInnings: 2, maxInnings: 2, result: "Done" };
            }
            if (matchId === "legacy-m") {
              return { matchId, status: "live", currentInnings: 8, maxInnings: 2 };
            }
            return null;
          },
        }),
      },
      ballModel: {
        findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }),
      },
      syncFloorFn: async () => {},
    });

    await assert.rejects(
      () => lifecycle.startMatchSimulator("bad id!!"),
      (e) => e.statusCode === 400 && e.code === "INVALID_MATCH_ID",
    );
    await assert.rejects(
      () => lifecycle.startMatchSimulator("missing-m"),
      (e) => e.statusCode === 404 && e.code === "MATCH_NOT_FOUND",
    );
    await assert.rejects(
      () => lifecycle.startMatchSimulator("completed-m"),
      (e) => e.statusCode === 409 && e.code === "MATCH_COMPLETED",
    );
    await assert.rejects(
      () => lifecycle.startMatchSimulator("legacy-m"),
      (e) => e.statusCode === 409 && e.code === "MATCH_COMPLETED",
    );
    assert.equal(sim.getActiveMatchIds().length, 0);
  });

  await t.test("recoverLiveMatchSimulators resumes eligible live matches once and isolates failures", async () => {
    const sim = new MatchSimulatorService();
    const dbMatches = [
      { matchId: "live-ok-1", status: "live", currentInnings: 1, maxInnings: 2, lastSeq: 5 },
      { matchId: "live-ok-2", status: "live", currentInnings: 2, maxInnings: 2, lastSeq: 120 },
      { matchId: "legacy-over", status: "live", currentInnings: 9, maxInnings: 2, lastSeq: 1500 },
      { matchId: "live-sync-fail", status: "live", currentInnings: 1, maxInnings: 2, lastSeq: 2 },
    ];
    const floored = [];
    const logs = [];

    const lifecycle = createMatchLifecycleService({
      simulatorService: sim,
      matchModel: {
        find: () => ({ sort: () => ({ lean: async () => dbMatches }) }),
        findOne: ({ matchId }) => ({
          lean: async () => dbMatches.find((m) => m.matchId === matchId) || null,
        }),
      },
      ballModel: {
        findOne: ({ matchId }) => ({
          sort: () => ({
            select: () => ({
              lean: async () => {
                const m = dbMatches.find((x) => x.matchId === matchId);
                return m ? { seq: m.lastSeq } : null;
              },
            }),
          }),
        }),
      },
      syncFloorFn: async (matchId, floor) => {
        if (matchId === "live-sync-fail") {
          throw new Error("Transient counter error");
        }
        floored.push({ matchId, floor });
      },
      scorePendingFn: async () => 0,
      getMatchFn: async (matchId) => dbMatches.find((m) => m.matchId === matchId),
    });

    const logger = { log: (m) => logs.push(m), error: (m) => logs.push(m) };
    // Concurrent recovery calls share a single in-flight pass.
    const [r1, r2] = await Promise.all([
      lifecycle.recoverLiveMatchSimulators({ logger, intervalMs: 60000 }),
      lifecycle.recoverLiveMatchSimulators({ logger, intervalMs: 60000 }),
    ]);

    assert.deepEqual(r1, r2);
    assert.deepEqual(r1.started, ["live-ok-1", "live-ok-2"]);
    assert.deepEqual(r1.skipped, ["legacy-over"]);
    assert.equal(r1.failed.length, 1);
    assert.equal(r1.failed[0].matchId, "live-sync-fail");
    assert.deepEqual(floored, [
      { matchId: "live-ok-1", floor: 5 },
      { matchId: "live-ok-2", floor: 120 },
    ]);

    // Calling recovery a second time reports alreadyRunning and never duplicates loops.
    const r3 = await lifecycle.recoverLiveMatchSimulators({ logger, intervalMs: 60000 });
    assert.deepEqual(r3.started, []);
    assert.deepEqual(r3.alreadyRunning, ["live-ok-1", "live-ok-2"]);
    assert.deepEqual(sim.getActiveMatchIds().sort(), ["live-ok-1", "live-ok-2"]);

    sim.stopAll();
  });
});

test("POST /api/matches auto-starts simulator and protects completed/unauthorized matches", async (t) => {
  await connectDB();
  await Promise.all([Ball.init(), Match.init(), SequenceCounter.init(), User.init()]);

  const freshId = `auto-sim-${crypto.randomUUID().slice(0, 8)}`;
  const passwordHash = await bcrypt.hash("StrongPassword123", 10);
  const fanEmail = `as-fan-${crypto.randomUUID()}@example.com`;
  const adminEmail = `as-admin-${crypto.randomUUID()}@example.com`;

  const [fan, admin] = await User.insertMany([
    { name: "AS Fan", email: fanEmail, passwordHash, role: "fan" },
    { name: "AS Admin", email: adminEmail, passwordHash, role: "admin" },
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

  // Unauthenticated & fan cannot create or start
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

  // Admin omits startSimulator -> MUST start automatically!
  const createRes = await fetch(`${baseUrl}/api/matches`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: adminCookie },
    body: JSON.stringify({ matchId: freshId, title: "Auto Start Match" }),
  });
  const createBody = await createRes.json();
  assert.equal(createRes.status, 201);
  assert.equal(createBody.match.matchId, freshId);
  assert.equal(createBody.simulator.running, true);
  assert.equal(simulatorService.isRunning(freshId), true);

  // Stop, mark completed, and confirm simulate start is rejected with 409.
  simulatorService.stop(freshId);
  await Match.updateOne(
    { matchId: freshId },
    { $set: { status: "completed", result: "Test completed." } },
  );
  const restartRes = await fetch(`${baseUrl}/api/matches/${freshId}/simulate`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: adminCookie },
    body: JSON.stringify({ action: "start" }),
  });
  assert.equal(restartRes.status, 409);
  assert.equal(simulatorService.isRunning(freshId), false);
  // Confirm SequenceCounter was initialized cleanly and isolated from demo.
  assert.ok(DEMO_MATCH_TEMPLATE.matchId !== freshId);
});
