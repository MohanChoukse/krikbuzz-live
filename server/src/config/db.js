const mongoose = require("mongoose");

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeErrorMessage(message, uri) {
  let sanitized = String(message)
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"'`]+/gi, "[MongoDB URI redacted]")
    .replace(
      /\b(user(?:name)?|pass(?:word)?|pwd)\s*[:=]\s*(['"]?)[^\s,;]+/gi,
      "$1=[REDACTED]",
    );

  try {
    const parsedUri = new URL(uri);
    const credentials = [
      parsedUri.username,
      parsedUri.password,
      decodeURIComponent(parsedUri.username),
      decodeURIComponent(parsedUri.password),
    ];

    for (const credential of credentials) {
      if (credential) {
        sanitized = sanitized.replace(
          new RegExp(escapeRegExp(credential), "gi"),
          "[REDACTED]",
        );
      }
    }
  } catch {
    return sanitized;
  }

  return sanitized;
}

async function connectDB() {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    throw new Error("MONGODB_URI is not configured.");
  }

  try {
    await mongoose.connect(uri);
    console.log("MongoDB connected successfully.");
  } catch (error) {
    console.error("MongoDB connection diagnostics:", {
      name: error.name || "Error",
      code:
        typeof error.code === "string" || typeof error.code === "number"
          ? error.code
          : null,
      codeName:
        typeof error.codeName === "string" ? error.codeName : null,
      message: sanitizeErrorMessage(error.message || "No error message", uri),
    });
    throw error;
  }
}

module.exports = connectDB;
