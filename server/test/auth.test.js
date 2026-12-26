require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { after, before, test } = require("node:test");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const User = require("../src/models/User");
const { getJwtSecret } = require("../src/utils/auth");

let server;
let baseUrl;
let testEmail;

before(async () => {
  await connectDB();
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/auth`;
  testEmail = `auth-test-${crypto.randomUUID()}@example.com`;
});

after(async () => {
  if (testEmail) {
    await User.deleteOne({ email: testEmail });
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
    assert.equal("passwordHash" in body.user, false);
    assert.equal(typeof body.token, "string");
    assert.ok(body.token.length > 20);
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

  await t.test("short password is rejected", async () => {
    const response = await request("/signup", {
      name: "Other User",
      email: "short-password@example.com",
      password: "short",
    });

    assert.equal(response.status, 400);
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

  await t.test("logout clears the session cookie", async () => {
    const response = await request("/logout", {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie") || "", /Expires=/i);

    const meResponse = await request("/me");
    assert.equal(meResponse.status, 401);
  });
});
