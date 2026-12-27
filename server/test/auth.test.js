require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { after, before, test } = require("node:test");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const RevokedToken = require("../src/models/RevokedToken");
const User = require("../src/models/User");
const { getJwtSecret, hashAuthToken } = require("../src/utils/auth");

let server;
let baseUrl;
let testEmail;
const createdEmails = [];
const revokedTokenHashes = [];

before(async () => {
  await connectDB();
  await RevokedToken.init();
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/auth`;
  testEmail = `auth-test-${crypto.randomUUID()}@example.com`;
  createdEmails.push(testEmail);
});

after(async () => {
  if (createdEmails.length > 0) {
    await User.deleteMany({ email: { $in: createdEmails } });
  }
  if (revokedTokenHashes.length > 0) {
    await RevokedToken.deleteMany({
      tokenHash: { $in: revokedTokenHashes },
    });
  }

  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  await mongoose.disconnect();
});

async function request(path, body, cookie, origin, bearerToken) {
  const headers = { "content-type": "application/json" };
  if (cookie) {
    headers.cookie = cookie;
  }
  if (origin) {
    headers.origin = origin;
  }
  if (bearerToken) {
    headers.authorization = `Bearer ${bearerToken}`;
  }

  return fetch(`${baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("signup, login, current-user, and logout flow", async (t) => {
  let sessionCookie;
  let bearerToken;

  await t.test("signup creates a fan, returns {token, user}, and sets an HttpOnly cookie", async () => {
    const response = await request("/signup", {
      name: "  Test User  ",
      email: testEmail.toUpperCase(),
      password: "StrongPassword123",
      role: "admin",
    });
    const body = await response.json();

    assert.equal(response.status, 201);
    assert.equal(body.user.name, "Test User");
    assert.equal(body.user.email, testEmail);
    assert.equal(body.user.role, "fan");
    assert.equal("password" in body.user, false);
    assert.equal("passwordHash" in body.user, false);
    assert.equal(typeof body.token, "string");
    assert.ok(body.token.length > 20);
    const claims = jwt.decode(body.token);
    assert.equal(claims.sub, (await User.findOne({ email: testEmail }))._id.toString());
    assert.equal(Number.isFinite(claims.exp), true);
    assert.equal("role" in claims, false);
    assert.match(response.headers.get("set-cookie") || "", /HttpOnly/i);
    sessionCookie = response.headers.get("set-cookie").split(";")[0];
    bearerToken = body.token;

    const storedUser = await User.findOne({ email: testEmail }).select(
      "+passwordHash",
    );
    assert.ok(storedUser);
    assert.notEqual(storedUser.passwordHash, "StrongPassword123");
    assert.match(storedUser.passwordHash, /^\$2[aby]\$/);
  });

  await t.test("duplicate signup is rejected", async () => {
    const response = await request("/signup", {
      name: "Test User",
      email: testEmail,
      password: "StrongPassword123",
    });

    assert.equal(response.status, 409);
  });

  await t.test("invalid email is rejected", async () => {
    const response = await request("/signup", {
      name: "Other User",
      email: "not-an-email",
      password: "StrongPassword123",
    });

    assert.equal(response.status, 400);
  });

  await t.test("missing name is rejected", async () => {
    const response = await request("/signup", {
      email: "missing-name@example.com",
      password: "StrongPassword123",
    });

    assert.equal(response.status, 400);
  });

  await t.test("missing email and password are rejected", async () => {
    const missingEmail = await request("/signup", {
      name: "Other User",
      password: "StrongPassword123",
    });
    const missingPassword = await request("/signup", {
      name: "Other User",
      email: "missing-password@example.com",
    });

    assert.equal(missingEmail.status, 400);
    assert.equal(missingPassword.status, 400);
  });

  await t.test("short password is rejected", async () => {
    const response = await request("/signup", {
      name: "Other User",
      email: "short-password@example.com",
      password: "short",
    });

    assert.equal(response.status, 400);
  });

  await t.test("unexpected public signup roles still create fans", async () => {
    const unexpectedRoleEmail = `auth-role-${crypto.randomUUID()}@example.com`;
    createdEmails.push(unexpectedRoleEmail);
    const response = await request("/signup", {
      name: "Other User",
      email: unexpectedRoleEmail,
      password: "StrongPassword123",
      role: "superadmin",
    });
    const body = await response.json();

    assert.equal(response.status, 201);
    assert.equal(body.user.role, "fan");
  });

  await t.test("cross-origin signup is rejected", async () => {
    const response = await request(
      "/signup",
      {
        name: "Other User",
        email: "cross-origin@example.com",
        password: "StrongPassword123",
      },
      undefined,
      "https://attacker.example",
    );

    assert.equal(response.status, 403);
  });

  await t.test("valid login succeeds, returns {token, user}, and sets cookie", async () => {
    const response = await request("/login", {
      email: testEmail,
      password: "StrongPassword123",
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.user.email, testEmail);
    assert.equal("passwordHash" in body.user, false);
    assert.equal(typeof body.token, "string");
    assert.ok(body.token.length > 20);
    assert.match(response.headers.get("set-cookie") || "", /HttpOnly/i);
    sessionCookie = response.headers.get("set-cookie").split(";")[0];
    bearerToken = body.token;
  });

  await t.test("incorrect password is rejected generically", async () => {
    const response = await request("/login", {
      email: testEmail,
      password: "WrongPassword123",
    });

    assert.equal(response.status, 401);
    assert.equal((await response.json()).message, "Invalid email or password.");
  });

  await t.test("unknown email is rejected generically", async () => {
    const response = await request("/login", {
      email: "unknown@example.com",
      password: "StrongPassword123",
    });

    assert.equal(response.status, 401);
    assert.equal((await response.json()).message, "Invalid email or password.");
  });

  await t.test("login rejects missing credentials and malformed email", async () => {
    const missingEmail = await request("/login", {
      password: "StrongPassword123",
    });
    const missingPassword = await request("/login", { email: testEmail });
    const invalidEmail = await request("/login", {
      email: "not-an-email",
      password: "StrongPassword123",
    });

    assert.equal(missingEmail.status, 400);
    assert.equal(missingPassword.status, 400);
    assert.equal(invalidEmail.status, 400);
  });

  await t.test("current-user endpoint accepts the session cookie and Authorization Bearer token", async () => {
    const cookieRes = await request("/me", undefined, sessionCookie);
    const cookieBody = await cookieRes.json();

    assert.equal(cookieRes.status, 200);
    assert.equal(cookieBody.user.email, testEmail);
    assert.equal("passwordHash" in cookieBody.user, false);

    const bearerRes = await request("/me", undefined, undefined, undefined, bearerToken);
    const bearerBody = await bearerRes.json();
    assert.equal(bearerRes.status, 200);
    assert.equal(bearerBody.user.email, testEmail);
    assert.equal("passwordHash" in bearerBody.user, false);

    const badBearerRes = await request("/me", undefined, undefined, undefined, "invalid.jwt.token");
    assert.equal(badBearerRes.status, 401);
  });

  await t.test("current-user endpoint rejects a missing cookie", async () => {
    const response = await request("/me");
    assert.equal(response.status, 401);
  });

  await t.test("current-user endpoint rejects an invalid token", async () => {
    const response = await request("/me", undefined, "krikbuzz_session=invalid");
    assert.equal(response.status, 401);
  });

  await t.test("current-user endpoint rejects a modified token", async () => {
    const modifiedToken = `${bearerToken.slice(0, -1)}${bearerToken.endsWith("a") ? "b" : "a"}`;
    const response = await request("/me", undefined, undefined, undefined, modifiedToken);
    assert.equal(response.status, 401);
  });

  await t.test("current-user endpoint rejects an expired token", async () => {
    const storedUser = await User.findOne({ email: testEmail });
    const expiredToken = jwt.sign({}, getJwtSecret(), {
      subject: storedUser._id.toString(),
      expiresIn: -1,
    });
    const response = await request("/me", undefined, undefined, undefined, expiredToken);
    assert.equal(response.status, 401);
    assert.match((await response.json()).message, /expired/i);
  });

  await t.test("current-user endpoint reflects role changes after token issuance", async () => {
    await User.updateOne({ email: testEmail }, { $set: { role: "admin" } });
    const adminResponse = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      bearerToken,
    );
    assert.equal(adminResponse.status, 200);
    assert.equal((await adminResponse.json()).user.role, "admin");

    await User.updateOne({ email: testEmail }, { $set: { role: "fan" } });
    const fanResponse = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      bearerToken,
    );
    assert.equal(fanResponse.status, 200);
    assert.equal((await fanResponse.json()).user.role, "fan");
  });

  await t.test("logout revokes cookie sessions and their matching bearer token", async () => {
    const beforeCookieLogout = await request("/me", undefined, sessionCookie);
    assert.equal(beforeCookieLogout.status, 200);
    const beforeBearerLogout = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      bearerToken,
    );
    assert.equal(beforeBearerLogout.status, 200);

    const response = await request("/logout", {}, sessionCookie);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie") || "", /Expires=/i);
    const tokenHash = hashAuthToken(bearerToken);
    revokedTokenHashes.push(tokenHash);

    const storedRevocation = await RevokedToken.findOne({
      tokenHash,
    })
      .select("+tokenHash")
      .lean();
    assert.ok(storedRevocation);
    assert.notEqual(storedRevocation.tokenHash, bearerToken);
    assert.ok(storedRevocation.expiresAt > new Date());
    const indexes = await RevokedToken.collection.indexes();
    assert.ok(
      indexes.some(
        (index) =>
          index.key.expiresAt === 1 && index.expireAfterSeconds === 0,
      ),
    );

    const cookieAfterLogout = await request("/me", undefined, sessionCookie);
    const bearerAfterLogout = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      bearerToken,
    );
    assert.equal(cookieAfterLogout.status, 401);
    assert.equal(bearerAfterLogout.status, 401);
    assert.match((await bearerAfterLogout.json()).message, /revoked/i);
  });

  await t.test("logout revokes a Bearer-only session and is idempotent", async () => {
    const loginResponse = await request("/login", {
      email: testEmail,
      password: "StrongPassword123",
    });
    const loginBody = await loginResponse.json();
    assert.equal(loginResponse.status, 200);
    const token = loginBody.token;
    const cookie = loginResponse.headers.get("set-cookie").split(";")[0];

    const beforeLogout = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      token,
    );
    assert.equal(beforeLogout.status, 200);

    const response = await request(
      "/logout",
      {},
      undefined,
      undefined,
      token,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie") || "", /Expires=/i);
    revokedTokenHashes.push(hashAuthToken(token));

    const bearerAfterLogout = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      token,
    );
    const cookieAfterLogout = await request("/me", undefined, cookie);
    assert.equal(bearerAfterLogout.status, 401);
    assert.equal(cookieAfterLogout.status, 401);

    const repeatedLogout = await request(
      "/logout",
      {},
      undefined,
      undefined,
      token,
    );
    assert.equal(repeatedLogout.status, 200);
  });

  await t.test("logout without a token still clears the cookie", async () => {
    const response = await request("/logout", {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie") || "", /Expires=/i);
  });

  await t.test("deleted users cannot continue using an unexpired token", async () => {
    const loginResponse = await request("/login", {
      email: testEmail,
      password: "StrongPassword123",
    });
    const loginBody = await loginResponse.json();
    assert.equal(loginResponse.status, 200);

    const responseBeforeDelete = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      loginBody.token,
    );
    assert.equal(responseBeforeDelete.status, 200);

    await User.deleteOne({ email: testEmail });
    const responseAfterDelete = await request(
      "/me",
      undefined,
      undefined,
      undefined,
      loginBody.token,
    );
    assert.equal(responseAfterDelete.status, 401);
  });
});
