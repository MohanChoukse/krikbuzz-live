require("dotenv").config();

const http = require("http");
const mongoose = require("mongoose");
const app = require("./app");
const connectDB = require("./config/db");
const { DEMO_MATCH_ID, ensureDemoMatch } = require("./services/matchService");
const {
  scoreCompletedOver,
  scorePendingCompletedOvers,
} = require("./services/predictionService");
const simulatorService = require("./services/simulatorService");
const websocketService = require("./services/websocketService");

const port = process.env.PORT || 5000;

async function startServer() {
  try {
    await connectDB();
    const demoMatch = await ensureDemoMatch();
    await scorePendingCompletedOvers(DEMO_MATCH_ID).catch((error) => {
      console.error(
        `[Predictions:${DEMO_MATCH_ID}] Startup sweep failed:`,
        error?.name || "Error",
      );
    });

    const server = http.createServer(app);
    websocketService.attach(server);
    simulatorService.setOnBallPersisted(({ ball, match }) => {
      websocketService.publishBall(ball, match);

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
      if (demoMatch.status === "completed") {
        console.log(
          `Demo match "${DEMO_MATCH_ID}" is already completed; simulator not started.`,
        );
      } else {
        simulatorService.start(DEMO_MATCH_ID);
        console.log(`Demo match simulator started for "${DEMO_MATCH_ID}".`);
      }
    });

    const shutdown = async () => {
      simulatorService.stopAll();
      simulatorService.setOnBallPersisted(null);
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
