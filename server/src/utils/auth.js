const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const AUTH_COOKIE_NAME = "krikbuzz_session";
const TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;

  if (
    !secret ||
    secret.length < 32 ||
    /your|change.?me|placeholder/i.test(secret)
  ) {
    throw new Error("JWT_SECRET must be configured with a strong secret.");
  }

  return secret;
}

function createAuthToken(userId) {
  return jwt.sign({}, getJwtSecret(), {
    algorithm: "HS256",
    subject: String(userId),
    expiresIn: TOKEN_LIFETIME_SECONDS,
  });
}

function verifyAuthToken(token) {
  const payload = jwt.verify(token, getJwtSecret(), {
    algorithms: ["HS256"],
  });

  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.sub !== "string" ||
    !Number.isFinite(payload.exp)
  ) {
    throw new jwt.JsonWebTokenError("Invalid authentication token.");
  }

  return payload;
}

function hashAuthToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

function getAuthCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    // Vercel and Render use different sites; browsers require None for cross-site credentials.
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    path: "/",
  };
}

module.exports = {
  AUTH_COOKIE_NAME,
  TOKEN_LIFETIME_SECONDS,
  createAuthToken,
  hashAuthToken,
  getAuthCookieOptions,
  getJwtSecret,
  verifyAuthToken,
};
