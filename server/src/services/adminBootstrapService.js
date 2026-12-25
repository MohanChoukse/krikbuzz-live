const bcrypt = require("bcryptjs");
const User = require("../models/User");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_ROUNDS = 12; // Matches authRoutes.js passwordRounds.

/**
 * Safely bootstraps a single initial Admin account from environment variables
 * (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, optional `ADMIN_NAME`).
 *
 * - Never hardcodes default credentials.
 * - Hashes passwords with bcryptjs (12 rounds, matching authRoutes.js).
 * - Preserves existing users: skips if any admin already exists or if a user
 *   with ADMIN_EMAIL already exists.
 * - Never logs passwords, hashes, emails, or tokens.
 */
async function bootstrapAdminFromEnv({
  env = process.env,
  userModel = User,
  logger = console,
} = {}) {
  const rawEmail = typeof env.ADMIN_EMAIL === "string" ? env.ADMIN_EMAIL.trim().toLowerCase() : "";
  const rawPassword = typeof env.ADMIN_PASSWORD === "string" ? env.ADMIN_PASSWORD : "";
  const rawName = typeof env.ADMIN_NAME === "string" && env.ADMIN_NAME.trim().length > 0
    ? env.ADMIN_NAME.trim().slice(0, 100)
    : "Krikbuzz Admin";

  if (!rawEmail && !rawPassword) {
    return { status: "skipped", reason: "env_not_configured" };
  }

  if (!rawEmail || !EMAIL_PATTERN.test(rawEmail)) {
    logger.error("[AdminBootstrap] Skipped: ADMIN_EMAIL is missing or invalid.");
    return { status: "invalid", reason: "invalid_email" };
  }

  if (!rawPassword || rawPassword.length < 8 || Buffer.byteLength(rawPassword, "utf8") > 72) {
    logger.error("[AdminBootstrap] Skipped: ADMIN_PASSWORD must be 8–72 UTF-8 bytes.");
    return { status: "invalid", reason: "invalid_password" };
  }

  const existingAdmin = await userModel.exists({ role: "admin" });
  if (existingAdmin) {
    return { status: "skipped", reason: "admin_already_exists" };
  }

  const existingByEmail = await userModel.findOne({ email: rawEmail }).select("role").lean();
  if (existingByEmail) {
    logger.error(
      "[AdminBootstrap] Skipped: an account with ADMIN_EMAIL already exists and was preserved.",
    );
    return { status: "skipped", reason: "email_already_exists" };
  }

  const passwordHash = await bcrypt.hash(rawPassword, PASSWORD_ROUNDS);
  try {
    const created = await userModel.create({
      name: rawName,
      email: rawEmail,
      passwordHash,
      role: "admin",
    });
    logger.log("[AdminBootstrap] Initial admin account created successfully.");
    return {
      status: "created",
      userId: created._id.toString(),
      role: created.role,
    };
  } catch (error) {
    if (error && error.code === 11000) {
      return { status: "skipped", reason: "email_already_exists" };
    }
    throw error;
  }
}

module.exports = {
  PASSWORD_ROUNDS,
  bootstrapAdminFromEnv,
};
