require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const User = require("../src/models/User");
const { bootstrapAdminFromEnv } = require("../src/services/adminBootstrapService");

test("Admin bootstrap, public signup role guard, and /api/admin/ai/metrics authorization", async (t) => {
  await connectDB();
  await User.init();

  const createdEmails = [];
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
    await mongoose.disconnect();
  });

  // 1. Skips safely when ADMIN_EMAIL / ADMIN_PASSWORD are not set
  const skipped = await bootstrapAdminFromEnv({ env: {}, logger: captureLogger });
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.reason, "env_not_configured");

  // 2. Rejects weak password without creating user
  const adminEmail = `adm-boot-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const adminPassword = `AdminPass-${crypto.randomUUID().slice(0, 8)}!`;
  createdEmails.push(adminEmail);

  const weakRes = await bootstrapAdminFromEnv({
    env: { ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: "short" },
    logger: captureLogger,
  });
  assert.equal(weakRes.status, "invalid");
  assert.equal(weakRes.reason, "invalid_password");

  // 3. Preserves existing fan account with same email (does not overwrite/promote silently)
  const fanEmail = `fan-keep-${crypto.randomUUID().slice(0, 8)}@example.com`;
  createdEmails.push(fanEmail);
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
  const fanCookie = fanSignup.headers.getSetCookie()[0].split(";")[0];

  const preserveRes = await bootstrapAdminFromEnv({
    env: { ADMIN_EMAIL: fanEmail, ADMIN_PASSWORD: adminPassword },
    logger: captureLogger,
  });
  assert.equal(preserveRes.status, "skipped");
  assert.equal(preserveRes.reason, "email_already_exists");
  const fanStillFan = await User.findOne({ email: fanEmail }).lean();
  assert.equal(fanStillFan.role, "fan");

  // 4. Creates admin cleanly when no admin exists (or uses isolated mock if an admin already exists in DB)
  const existingRealAdmin = await User.exists({ role: "admin" });
  if (!existingRealAdmin) {
    const created = await bootstrapAdminFromEnv({
      env: {
        ADMIN_EMAIL: adminEmail,
        ADMIN_PASSWORD: adminPassword,
        ADMIN_NAME: "Bootstrap Admin",
      },
      logger: captureLogger,
    });
    assert.equal(created.status, "created");
    assert.equal(created.role, "admin");

    // Idempotent second run skips without overwriting
    const secondRun = await bootstrapAdminFromEnv({
      env: { ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: adminPassword },
      logger: captureLogger,
    });
    assert.equal(secondRun.status, "skipped");
    assert.equal(secondRun.reason, "admin_already_exists");
  } else {
    // Create an isolated test admin directly for login/endpoint verification without touching existing admin
    const hash = await bcrypt.hash(adminPassword, 12);
    await User.create({
      name: "Test Admin",
      email: adminEmail,
      passwordHash: hash,
      role: "admin",
    });
  }

  // Ensure no secrets/passwords/emails appear in bootstrap logs
  const logText = logs.join("\n");
  assert.equal(logText.includes(adminPassword), false);
  assert.equal(logText.includes(adminEmail), false);

  // 5. Fan is rejected (403) and unauthenticated is rejected (401) on /api/admin/ai/metrics
  assert.equal((await fetch(`${baseUrl}/api/admin/ai/metrics`)).status, 401);
  assert.equal(
    (await fetch(`${baseUrl}/api/admin/ai/metrics`, { headers: { cookie: fanCookie } })).status,
    403,
  );

  // 6. Admin can log in via /api/auth/login and access /api/admin/ai/metrics (200)
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.user.role, "admin");
  const adminCookie = loginRes.headers.getSetCookie()[0].split(";")[0];

  const metricsRes = await fetch(`${baseUrl}/api/admin/ai/metrics`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(metricsRes.status, 200);
  const metricsBody = await metricsRes.json();
  assert.equal(metricsBody.success, true);
  assert.equal(Array.isArray(metricsBody.modules), true);
  assert.equal(metricsBody.modules.length, 4);
});
