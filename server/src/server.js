require("dotenv").config();

const http = require("http");
const mongoose = require("mongoose");
const app = require("./app");
const connectDB = require("./config/db");
const { ensurePredictionCycleIndex } = require("./models/Prediction");
const RevokedToken = require("./models/RevokedToken");
const { bootstrapAdminFromEnv } = require("./services/adminBootstrapService");
const commentaryService = require("./services/commentaryService");
const { recoverLiveMatchSimulators } = require("./services/matchLifecycleService");
const { ensureDemoMatch } = require("./services/matchService");
const matchSummaryService = require("./services/matchSummaryService");
const { scoreCompletedOver } = require("./services/predictionService");
const pushNotificationService = require("./services/pushNotificationService");
const simulatorService = require("./services/simulatorService");
const websocketService = require("./services/websocketService");
const { restorePersistedQuotaCooldowns } = require("./services/geminiQuotaPersistence");
const {
  restoreCommentaryProviderCooldowns,
} = require("./services/commentaryProviderRouter");

const port = process.env.PORT || 5000;

async function startServer() {
  try {
    await connectDB();
    const restoredQuotaCooldowns = await restorePersistedQuotaCooldowns();
    console.log(`[GeminiQuota] Restored ${restoredQuotaCooldowns} active credential cooldown(s).`);
    const restoredCommentaryCooldowns = await restoreCommentaryProviderCooldowns();
    console.log(`[CommentaryRouter] Restored ${restoredCommentaryCooldowns} provider cooldown(s).`);
    await ensurePredictionCycleIndex();
    await RevokedToken.createIndexes();
    await bootstrapAdminFromEnv().catch((error) => {
      console.error("[AdminBootstrap] Startup check failed:", error?.name || "Error");
    });
    await ensureDemoMatch();
    await commentaryService.start();

    const server = http.createServer(app);
    websocketService.attach(server);
    simulatorService.setOnBallPersisted(async ({ ball, match, cycleStarted }) => {
      // Broadcast ball event immediately; never wait for AI commentary.
      websocketService.publishBall(ball, match);

      // Notify connected clients when a continuous match rolls into a new T20 cycle.
      if (cycleStarted) {
        websocketService.publishEvent(ball.matchId, {
          type: "cycle_started",
          matchId: ball.matchId,
          previousCycleNumber: cycleStarted.previousCycleNumber,
          cycleNumber: cycleStarted.cycleNumber,
          previousCycleResult: cycleStarted.previousCycleResult ?? null,
          seq: ball.seq,
        });
      }

      // Persist the job after publishing the ball; provider work stays asynchronous.
      await commentaryService.enqueueBall({ ball, match });

      // Generate milestone summaries asynchronously ONLY at innings/match milestones.
      if (cycleStarted && cycleStarted.previousCycleNumber) {
        void matchSummaryService
          .generateMilestoneSummary({
            matchId: ball.matchId,
            milestoneType: "match",
            cycleNumber: cycleStarted.previousCycleNumber,
          })
          .catch((error) => {
            console.error(
              `[MatchSummary:${ball.matchId}] Cycle summary failed:`,
              error?.name || "Error",
            );
          });
      } else if (match && match.status === "completed") {
        void matchSummaryService
          .generateMilestoneSummary({
            matchId: ball.matchId,
            milestoneType: "match",
            cycleNumber: ball.cycleNumber ?? 1,
          })
          .catch((error) => {
            console.error(
              `[MatchSummary:${ball.matchId}] Match summary failed:`,
              error?.name || "Error",
            );
          });
      } else if (
        ball.innings === 1 &&
        match &&
        match.firstInningsScore !== null &&
        match.firstInningsScore !== undefined &&
        match.target !== null &&
        match.target !== undefined
      ) {
        void matchSummaryService
          .generateMilestoneSummary({
            matchId: ball.matchId,
            milestoneType: "innings_1",
            cycleNumber: ball.cycleNumber ?? 1,
          })
          .catch((error) => {
            console.error(
              `[MatchSummary:${ball.matchId}] Innings 1 summary failed:`,
              error?.name || "Error",
            );
          });
      }

      // Dispatch Web Push notifications asynchronously without blocking simulation or WS.
      void pushNotificationService.handleBallPersisted({
        ball,
        match,
        cycleStarted,
      });

      // Score predictions once an over completes (6th legal delivery persisted).
      if (ball.legalDelivery && ball.ball === 6) {
        const cycleNumber = ball.cycleNumber ?? 1;
        void scoreCompletedOver(ball.matchId, ball.innings, ball.over, cycleNumber)
          .then((result) => {
            if (result.completed) {
              websocketService.publishEvent(ball.matchId, {
                type: "leaderboard_updated",
                matchId: ball.matchId,
                cycleNumber,
                innings: ball.innings,
                over: ball.over,
                scoredCount: result.scoredCount,
                totalRuns: result.totalRuns,
                actualBucket: result.actualBucket,
              });
            }
          })
          .catch((error) => {
            console.error(
              `[Predictions:${ball.matchId}] Over scoring failed:`,
              error?.name || "Error",
            );
          });
      }
    });

    server.listen(port, () => {
      console.log(`Server listening on port ${port}`);
      console.log(`WebSocket endpoint ready on path /ws`);
      void recoverLiveMatchSimulators()
        .then((summary) => {
          console.log("[Lifecycle] Startup recovery summary:", summary);
        })
        .catch((error) => {
          console.error(
            "[Lifecycle] Startup recovery error:",
            error?.name || "Error",
          );
        });
    });

    const shutdown = async () => {
      simulatorService.stopAll();
      simulatorService.setOnBallPersisted(null);
      await commentaryService.shutdown();
      await websocketService.close();
      await new Promise((resolve) => server.close(resolve));
      await mongoose.disconnect();
      process.exit(0);
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    console.error(
      "Server startup failed:",
      error?.name || "Error",
      "- check MONGODB_URI, Atlas credentials, and network access.",
    );
    process.exitCode = 1;
  }
}

startServer();
