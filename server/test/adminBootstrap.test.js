require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const CommentaryBackfillState = require("../src/models/CommentaryBackfillState");
const Match = require("../src/models/Match");
const User = require("../src/models/User");
const { bootstrapAdminFromEnv } = require("../src/services/adminBootstrapService");
const { DEMO_MATCH_TEMPLATE } = require("../src/services/matchService");

function createInMemoryUserModel(initialUsers = []) {
  const users = [...initialUsers];
  return {
    users,
    async exists(filter) {
      return users.some((u) => Object.entries(filter).every(([k, v]) => u[k] === v));
    },
    findOne(filter) {
      const match = users.find((u) => Object.entries(filter).every(([k, v]) => u[k] === v)) || null;
      return {
        select() {
          return {
            async lean() {
              return match ? { ...match } : null;
            },
          };
        },
      };
    },
    async create(doc) {
      const created = {
        _id: crypto.randomUUID(),
        ...doc,
      };
      users.push(created);
      return created;
    },
  };
}

test("Admin bootstrap (isolated mock), public signup role guard, Bearer auth, and /api/admin/ai/metrics authorization", async (t) => {
  await connectDB();
  await User.init();

  const createdEmails = [];
  const createdBackfillMatchIds = [];
  const createdMatchIds = [];
  const logs = [];
  const captureLogger = {
    log: (...args) => logs.push(args.join(" ")),
    error: (...args) => logs.push(args.join(" ")),
  };

  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    if (createdEmails.length > 0) {
      await User.deleteMany({ email: { $in: createdEmails } });
    }
    if (createdBackfillMatchIds.length > 0) {
      await CommentaryBackfillState.deleteMany({
        matchId: { $in: createdBackfillMatchIds },
      });
    }
    if (createdMatchIds.length > 0) {
      await Match.deleteMany({ matchId: { $in: createdMatchIds } });
    }
    await mongoose.disconnect();
  });

  const adminEmail = `adm-boot-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const adminPassword = `AdminPass-${crypto.randomUUID().slice(0, 8)}!`;
  const fanEmail = `fan-keep-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const backfillMatchId = `admin-backfill-${crypto.randomUUID().slice(0, 8)}`;
  const simulationMatchId = `admin-sim-${crypto.randomUUID().slice(0, 8)}`;
  createdEmails.push(adminEmail, fanEmail);
  createdBackfillMatchIds.push(backfillMatchId);
  createdMatchIds.push(simulationMatchId);

  // 1. Isolated bootstrap unit checks (completely independent of live MongoDB Atlas admin state)
  const mockModel = createInMemoryUserModel([
    { _id: "fan-1", name: "Existing Fan", email: fanEmail, role: "fan" },
  ]);

  const skipped = await bootstrapAdminFromEnv({
    env: {},
    userModel: mockModel,
    logger: captureLogger,
  });
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.reason, "env_not_configured");

  const weakRes = await bootstrapAdminFromEnv({
    env: { ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: "short" },
    userModel: mockModel,
    logger: captureLogger,
  });
  assert.equal(weakRes.status, "invalid");
  assert.equal(weakRes.reason, "invalid_password");

  // Existing fan account with ADMIN_EMAIL is preserved and never overwritten
  const preserveRes = await bootstrapAdminFromEnv({
    env: { ADMIN_EMAIL: fanEmail, ADMIN_PASSWORD: adminPassword },
    userModel: mockModel,
    logger: captureLogger,
  });
  assert.equal(preserveRes.status, "skipped");
  assert.equal(preserveRes.reason, "email_already_exists");
  assert.equal(mockModel.users[0].role, "fan");

  // Creates initial admin with bcrypt hash when no admin exists
  const created = await bootstrapAdminFromEnv({
    env: {
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: adminPassword,
      ADMIN_NAME: "Bootstrap Admin",
    },
    userModel: mockModel,
    logger: captureLogger,
  });
  assert.equal(created.status, "created");
  assert.equal(created.role, "admin");
  const createdMockUser = mockModel.users.find((u) => u.email === adminEmail);
  assert.ok(createdMockUser);
  assert.match(createdMockUser.passwordHash, /^\$2[aby]\$/);

  // Idempotent second run skips without overwriting
  const secondRun = await bootstrapAdminFromEnv({
    env: { ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: adminPassword },
    userModel: mockModel,
    logger: captureLogger,
  });
  assert.equal(secondRun.status, "skipped");
  assert.equal(secondRun.reason, "admin_already_exists");

  // Ensure no secrets/passwords/emails appear in bootstrap logs
  const logText = logs.join("\n");
  assert.equal(logText.includes(adminPassword), false);
  assert.equal(logText.includes(adminEmail), false);

  // 2. Real Express RBAC checks using isolated test users (never touching real Atlas admins)
  const fanSignup = await fetch(`${baseUrl}/api/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Normal Fan",
      email: fanEmail,
      password: "StrongFanPassword123",
      role: "admin", // Public signup MUST ignore role and create fan!
    }),
  });
  assert.equal(fanSignup.status, 201);
  const fanBody = await fanSignup.json();
  assert.equal(fanBody.user.role, "fan");
  assert.equal(typeof fanBody.token, "string");

  const hash = await bcrypt.hash(adminPassword, 12);
  await User.create({
    name: "Isolated Test Admin",
    email: adminEmail,
    passwordHash: hash,
    role: "admin",
  });
  await Match.create({
    ...DEMO_MATCH_TEMPLATE,
    matchId: simulationMatchId,
    title: "Isolated Admin Auth Test Match",
  });

  // Unauthenticated (401) & Fan Bearer token (403) are rejected on /api/admin/ai/metrics
  assert.equal((await fetch(`${baseUrl}/api/admin/ai/metrics`)).status, 401);
  assert.equal(
    (
      await fetch(`${baseUrl}/api/matches/${simulationMatchId}/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "status" }),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/admin/ai/metrics`, {
        headers: { authorization: `Bearer ${fanBody.token}` },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/admin/ai/commentary/backfill`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fanBody.token}`,
        },
        body: JSON.stringify({ action: "pause", matchId: backfillMatchId }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/matches/${backfillMatchId}/simulate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fanBody.token}`,
        },
        body: JSON.stringify({ action: "status" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/matches/${simulationMatchId}/simulate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fanBody.token}`,
        },
        body: JSON.stringify({ action: "status" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/admin/ai/commentary/backfill`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fanBody.token}`,
        },
        body: JSON.stringify({
          action: "start",
          matchId: backfillMatchId,
          maxBalls: 1,
        }),
      })
    ).status,
    403,
  );

  // Admin can log in via /api/auth/login and access /api/admin/ai/metrics via cookie & Bearer token
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.user.role, "admin");
  assert.equal("passwordHash" in loginBody.user, false);
  assert.equal(typeof loginBody.token, "string");
  const adminCookie = loginRes.headers.getSetCookie()[0].split(";")[0];

  const [cookieMetrics, bearerMetrics] = await Promise.all([
    fetch(`${baseUrl}/api/admin/ai/metrics`, { headers: { cookie: adminCookie } }),
    fetch(`${baseUrl}/api/admin/ai/metrics`, {
      headers: { authorization: `Bearer ${loginBody.token}` },
    }),
  ]);
  assert.equal(cookieMetrics.status, 200);
  assert.equal(bearerMetrics.status, 200);
  const metricsBody = await bearerMetrics.json();
  assert.equal(metricsBody.success, true);
  assert.equal(Array.isArray(metricsBody.modules), true);
  assert.equal(metricsBody.modules.length, 4);
  assert.equal(typeof metricsBody.commentary.totalBalls, "number");
  assert.equal(typeof metricsBody.commentary.missingCommentaryCount, "number");
  assert.equal(Array.isArray(metricsBody.commentary.activeProviderCooldowns), true);

  const simulationStatus = await fetch(
    `${baseUrl}/api/matches/${simulationMatchId}/simulate`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${loginBody.token}`,
      },
      body: JSON.stringify({ action: "status" }),
    },
  );
  assert.equal(simulationStatus.status, 200);
  assert.equal((await simulationStatus.json()).action, "status");

  const startBackfill = await fetch(`${baseUrl}/api/admin/ai/commentary/backfill`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${loginBody.token}`,
    },
    body: JSON.stringify({
      action: "start",
      matchId: backfillMatchId,
      maxBalls: 1,
      batchSize: 1,
    }),
  });
  assert.equal(startBackfill.status, 200);
  assert.equal((await startBackfill.json()).result.status, "running");

  const pauseBackfill = await fetch(`${baseUrl}/api/admin/ai/commentary/backfill`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${loginBody.token}`,
    },
    body: JSON.stringify({ action: "pause", matchId: backfillMatchId }),
  });
  assert.equal(pauseBackfill.status, 200);
  assert.equal((await pauseBackfill.json()).result.status, "paused");
});
