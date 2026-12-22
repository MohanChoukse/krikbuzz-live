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
    subject: String(userId),
    expiresIn: TOKEN_LIFETIME_SECONDS,
  });
}

function getAuthCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
  };
}

module.exports = {
  AUTH_COOKIE_NAME,
  TOKEN_LIFETIME_SECONDS,
  createAuthToken,
  getAuthCookieOptions,
  getJwtSecret,
};
