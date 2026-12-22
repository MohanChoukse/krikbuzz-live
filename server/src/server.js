require("dotenv").config();

const http = require("http");
const mongoose = require("mongoose");
const app = require("./app");
const connectDB = require("./config/db");
const { DEMO_MATCH_ID, ensureDemoMatch } = require("./services/matchService");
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
      websocketService.publishBall(ball, match);
    });

    server.listen(port, () => {
      console.log(`Server listening on port ${port}`);
      console.log(`WebSocket endpoint ready on path /ws`);
      simulatorService.start(DEMO_MATCH_ID);
      console.log(`Demo match simulator started for "${DEMO_MATCH_ID}".`);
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
