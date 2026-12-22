require("dotenv").config();

const mongoose = require("mongoose");
const app = require("./app");
const connectDB = require("./config/db");
const { DEMO_MATCH_ID, ensureDemoMatch } = require("./services/matchService");
const simulatorService = require("./services/simulatorService");

const port = process.env.PORT || 5000;

async function startServer() {
  try {
    await connectDB();
    await ensureDemoMatch();

    const server = app.listen(port, () => {
      console.log(`Server listening on port ${port}`);
      simulatorService.start(DEMO_MATCH_ID);
      console.log(`Demo match simulator started for "${DEMO_MATCH_ID}".`);
    });

    const shutdown = async () => {
      simulatorService.stopAll();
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
