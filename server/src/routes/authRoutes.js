const bcrypt = require("bcryptjs");
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const RevokedToken = require("../models/RevokedToken");
const User = require("../models/User");
const {
  authenticateToken,
  getRequestTokens,
  requireSameOrigin,
} = require("../middleware/auth");
const {
  AUTH_COOKIE_NAME,
  createAuthToken,
  hashAuthToken,
  getAuthCookieOptions,
  TOKEN_LIFETIME_SECONDS,
  verifyAuthToken,
} = require("../utils/auth");

const router = express.Router();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const passwordRounds = 12;
const dummyPasswordHash = bcrypt.hashSync(
  "not-a-real-krikbuzz-password",
  passwordRounds,
);

function createAuthLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      message: "Too many attempts. Please try again later.",
    },
  });
}

const signupLimiter = createAuthLimiter();
const loginLimiter = createAuthLimiter();

function toPublicUser(user) {
  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    role: user.role,
  };
}

function setAuthCookie(res, userId) {
  const token = createAuthToken(userId);
  res.cookie(AUTH_COOKIE_NAME, token, {
    ...getAuthCookieOptions(),
    maxAge: TOKEN_LIFETIME_SECONDS * 1000,
  });
  return token;
}

async function revokePresentedToken(token) {
  let payload;
  try {
    payload = verifyAuthToken(token);
  } catch (error) {
    if (
      error.name === "TokenExpiredError" ||
      error.name === "JsonWebTokenError" ||
      error.name === "NotBeforeError"
    ) {
      return;
    }
    throw error;
  }

  const tokenHash = hashAuthToken(token);
  try {
    await RevokedToken.updateOne(
      { tokenHash },
      { $setOnInsert: { expiresAt: new Date(payload.exp * 1000) } },
      { upsert: true },
    );
  } catch (error) {
    if (error.code !== 11000) {
      throw error;
    }
  }
}

router.post("/signup", signupLimiter, requireSameOrigin, async (req, res) => {
  const { name, email, password } = req.body || {};
  const normalizedName = typeof name === "string" ? name.trim() : "";
  const normalizedEmail =
    typeof email === "string" ? email.trim().toLowerCase() : "";

  if (!normalizedName || normalizedName.length > 100) {
    return res
      .status(400)
      .json({ success: false, message: "Enter a name between 1 and 100 characters." });
  }

  if (!emailPattern.test(normalizedEmail)) {
    return res
      .status(400)
      .json({ success: false, message: "Enter a valid email address." });
  }

  if (typeof password !== "string" || password.length < 8) {
    return res.status(400).json({
      success: false,
      message: "Password must be at least 8 characters long.",
    });
  }

  if (Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({
      success: false,
      message: "Password must not exceed 72 UTF-8 bytes.",
    });
  }

  try {
    const passwordHash = await bcrypt.hash(password, passwordRounds);
    const user = await User.create({
      name: normalizedName,
      email: normalizedEmail,
      passwordHash,
    });

    const token = setAuthCookie(res, user._id);
    return res.status(201).json({
      success: true,
      message: "Account created successfully.",
      token,
      user: toPublicUser(user),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(409)
        .json({ success: false, message: "An account with this email already exists." });
    }

    if (error.name === "ValidationError") {
      return res
        .status(400)
        .json({ success: false, message: "Please check your signup details." });
    }

    throw error;
  }
});

router.post("/login", loginLimiter, requireSameOrigin, async (req, res) => {
  const { email, password } = req.body || {};
  const normalizedEmail =
    typeof email === "string" ? email.trim().toLowerCase() : "";

  if (
    !emailPattern.test(normalizedEmail) ||
    typeof password !== "string" ||
    password.length === 0
  ) {
    return res
      .status(400)
      .json({ success: false, message: "Enter a valid email and password." });
  }

  const user = await User.findOne({ email: normalizedEmail }).select(
    "+passwordHash",
  );
  const passwordMatches = await bcrypt.compare(
    password,
    user ? user.passwordHash : dummyPasswordHash,
  );

  if (!user || !passwordMatches) {
    return res
      .status(401)
      .json({ success: false, message: "Invalid email or password." });
  }

  const token = setAuthCookie(res, user._id);
  return res.json({
    success: true,
    message: "Login successful.",
    token,
    user: toPublicUser(user),
  });
});

router.get("/me", authenticateToken, (req, res) => {
  res.json({ success: true, user: req.user });
});

router.post("/logout", requireSameOrigin, async (req, res) => {
  try {
    for (const token of getRequestTokens(req)) {
      await revokePresentedToken(token);
    }
  } finally {
    res.clearCookie(AUTH_COOKIE_NAME, getAuthCookieOptions());
  }

  res.json({ success: true, message: "Logged out successfully." });
});

module.exports = router;
