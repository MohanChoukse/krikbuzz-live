const cors = require("cors");
const express = require("express");
const helmet = require("helmet");
const authRoutes = require("./routes/authRoutes");
const matchRoutes = require("./routes/matchRoutes");

const app = express();

app.use(helmet());
app.use(
  cors({
    origin: process.env.CLIENT_URL || "http://localhost:5173",
    credentials: true,
  }),
);
app.use(express.json({ limit: "10kb" }));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/auth", authRoutes);
app.use("/api/matches", matchRoutes);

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
