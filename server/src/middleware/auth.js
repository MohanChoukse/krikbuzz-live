const RevokedToken = require("../models/RevokedToken");
const User = require("../models/User");
const {
  AUTH_COOKIE_NAME,
  hashAuthToken,
  verifyAuthToken,
} = require("../utils/auth");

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

function getRequestTokens(req) {
  const authorization = req.get("authorization");
  const bearerMatch = authorization?.match(/^Bearer\s+(.+)$/i);
  const tokens = [];
  const bearerToken = bearerMatch?.[1].trim();
  const cookieToken = getCookieValue(req.headers.cookie, AUTH_COOKIE_NAME);

  if (bearerToken) {
    tokens.push(bearerToken);
  }

  if (cookieToken && !tokens.includes(cookieToken)) {
    tokens.push(cookieToken);
  }

  return tokens;
}

function getRequestToken(req) {
  return getRequestTokens(req)[0] || null;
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

  let payload;

  try {
    payload = verifyAuthToken(token);
  } catch (error) {
    if (
      error.name !== "TokenExpiredError" &&
      error.name !== "JsonWebTokenError" &&
      error.name !== "NotBeforeError"
    ) {
      return next(error);
    }

    const message =
      error.name === "TokenExpiredError"
        ? "Your session has expired. Please sign in again."
        : "Invalid authentication token.";
    return res.status(401).json({ success: false, message });
  }

  const revokedToken = await RevokedToken.exists({
    tokenHash: hashAuthToken(token),
    expiresAt: { $gt: new Date() },
  });
  if (revokedToken) {
    return res
      .status(401)
      .json({
        success: false,
        message: "Your session has been revoked. Please sign in again.",
      });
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

module.exports = {
  authenticateToken,
  getRequestTokens,
  requireRole,
  requireSameOrigin,
};
