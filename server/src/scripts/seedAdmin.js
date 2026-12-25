require("dotenv").config({ quiet: true });

const mongoose = require("mongoose");
const connectDB = require("../config/db");
const { bootstrapAdminFromEnv } = require("../services/adminBootstrapService");

async function main() {
  await connectDB();
  try {
    const result = await bootstrapAdminFromEnv();
    console.log("Admin bootstrap result:", {
      status: result.status,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.role ? { role: result.role } : {}),
    });
    if (result.status === "invalid") {
      process.exitCode = 1;
    } else if (result.status === "skipped" && result.reason === "env_not_configured") {
      console.error(
        "Set ADMIN_EMAIL and ADMIN_PASSWORD environment variables before running seed:admin.",
      );
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error("Admin bootstrap failed:", error?.name || "Error");
  process.exitCode = 1;
});
