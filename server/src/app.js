const cors = require("cors");
const express = require("express");
const helmet = require("helmet");
const {
  controlCommentaryBackfill,
  getAdminAIMetrics,
} = require("./controllers/aiController");
const {
  authenticateToken,
  requireRole,
  requireSameOrigin,
} = require("./middleware/auth");
const authRoutes = require("./routes/authRoutes");
const matchRoutes = require("./routes/matchRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const { getAIHealthStatus, MODULE_DEFINITIONS } = require("./services/aiProvider");

const app = express();
const configuredClientOrigin = new URL(
  process.env.CLIENT_URL || "http://localhost:5173",
).origin;

app.set("trust proxy", 1);
app.use(helmet());
app.use(
  cors({
    origin: configuredClientOrigin,
    credentials: true,
  }),
);
app.use(express.json({ limit: "10kb" }));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/api/ai/status", async (req, res) => {
  const moduleName = req.query.module === undefined ? "commentary" : req.query.module;
  if (
    typeof moduleName !== "string" ||
    !Object.prototype.hasOwnProperty.call(MODULE_DEFINITIONS, moduleName)
  ) {
    return res.status(400).json({
      success: false,
      message: "Unsupported AI module.",
    });
  }

  try {
    const status = await getAIHealthStatus({ moduleName });
    return res.status(200).json({ success: true, ai: status });
  } catch (error) {
    console.error(
      `[AIStatus:${moduleName}] Status check failed:`,
      error?.name || "Error",
    );
    return res.status(503).json({
      success: false,
      ai: {
        provider: "gemini",
        moduleName,
        available: false,
        errorCode: "status_check_failed",
        message: "Unable to check AI service status.",
      },
    });
  }
});

app.use("/api/auth", authRoutes);
app.use("/api/matches", matchRoutes);
app.use("/api/notifications", notificationRoutes);
app.get(
  "/api/admin/ai/metrics",
  authenticateToken,
  requireRole("admin"),
  getAdminAIMetrics,
);
app.post(
  "/api/admin/ai/commentary/backfill",
  requireSameOrigin,
  authenticateToken,
  requireRole("admin"),
  controlCommentaryBackfill,
);

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid JSON request body." });
  }

  console.error("Unhandled request error:", error.name || "Error");
  return res
    .status(500)
    .json({ success: false, message: "An unexpected error occurred." });
});

module.exports = app;
