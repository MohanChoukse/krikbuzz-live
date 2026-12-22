const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { AUTH_COOKIE_NAME, getJwtSecret } = require("../utils/auth");

function getCookieValue(cookieHeader, name) {
  if (!cookieHeader) {
    return null;
  }

  for (const item of cookieHeader.split(";")) {
    const separatorIndex = item.indexOf("=");
    if (separatorIndex < 0 || item.slice(0, separatorIndex).trim() !== name) {
      continue;
    }

    try {
      return decodeURIComponent(item.slice(separatorIndex + 1).trim());
    } catch {
      return null;
    }
  }

  return null;
}

function getRequestToken(req) {
  const authorization = req.get("authorization");
  if (authorization && authorization.startsWith("Bearer ")) {
    return authorization.slice(7).trim() || null;
  }

  return getCookieValue(req.headers.cookie, AUTH_COOKIE_NAME);
}

function requireSameOrigin(req, res, next) {
  const origin = req.get("origin");
  if (!origin) {
    return next();
  }

  const clientUrl = process.env.CLIENT_URL || "http://localhost:5173";
  if (origin !== new URL(clientUrl).origin) {
    return res
      .status(403)
      .json({ success: false, message: "Request origin is not allowed." });
  }

  return next();
}

async function authenticateToken(req, res, next) {
  const token = getRequestToken(req);
  if (!token) {
    return res
      .status(401)
      .json({ success: false, message: "Authentication is required." });
  }

  const secret = getJwtSecret();
  let payload;

  try {
    payload = jwt.verify(token, secret);
  } catch (error) {
    const message =
      error.name === "TokenExpiredError"
        ? "Your session has expired. Please sign in again."
        : "Invalid authentication token.";
    return res.status(401).json({ success: false, message });
  }

  if (!payload || typeof payload !== "object" || typeof payload.sub !== "string") {
    return res
      .status(401)
      .json({ success: false, message: "Invalid authentication token." });
  }

  const user = await User.findById(payload.sub).select("name email role");
  if (!user) {
    return res
      .status(401)
      .json({ success: false, message: "Invalid authentication token." });
  }

  req.user = {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    role: user.role,
  };

  return next();
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res
        .status(401)
        .json({ success: false, message: "Authentication is required." });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ success: false, message: "You do not have permission." });
    }

    return next();
  };
}

module.exports = { authenticateToken, requireRole, requireSameOrigin };
