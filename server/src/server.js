require("dotenv").config();

const http = require("http");
const mongoose = require("mongoose");
const app = require("./app");
const connectDB = require("./config/db");
const commentaryService = require("./services/commentaryService");
const { recoverLiveMatchSimulators } = require("./services/matchLifecycleService");
const { ensureDemoMatch } = require("./services/matchService");
const { scoreCompletedOver } = require("./services/predictionService");
const simulatorService = require("./services/simulatorService");
const websocketService = require("./services/websocketService");

const port = process.env.PORT || 5000;

async function startServer() {
  try {
    await connectDB();
    await ensureDemoMatch();

    const server = http.createServer(app);
    websocketService.attach(server);
    simulatorService.setOnBallPersisted(({ ball, match }) => {
      // Broadcast ball event immediately; never wait for AI commentary.
      websocketService.publishBall(ball, match);

      // Enqueue AI commentary asynchronously (non-blocking, bounded concurrency).
      commentaryService.enqueueBall({ ball, match });

      // Score predictions once an over completes (6th legal delivery persisted).
      if (ball.legalDelivery && ball.ball === 6) {
        void scoreCompletedOver(ball.matchId, ball.innings, ball.over)
          .then((result) => {
            if (result.completed) {
              websocketService.publishEvent(ball.matchId, {
                type: "leaderboard_updated",
                matchId: ball.matchId,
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
