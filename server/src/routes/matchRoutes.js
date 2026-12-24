const express = require("express");
const {
  createPrediction,
  getChatMessages,
  getLeaderboard,
  getMyPredictions,
  postChatMessage,
} = require("../controllers/communityController");
const {
  getMatch,
  getMatchBalls,
  listMatches,
  simulateMatch,
} = require("../controllers/matchController");
const {
  authenticateToken,
  requireRole,
  requireSameOrigin,
} = require("../middleware/auth");
const defaultChatRateLimiter = require("../services/chatRateLimiter");

const router = express.Router();

router.get("/", listMatches);
router.get("/:id", getMatch);
router.get("/:id/balls", getMatchBalls);
router.post(
  "/:id/simulate",
  requireSameOrigin,
  authenticateToken,
  requireRole("admin"),
  simulateMatch,
);

router.get("/:id/chat", getChatMessages);
router.post(
  "/:id/chat",
  requireSameOrigin,
  authenticateToken,
  requireRole("fan"),
  defaultChatRateLimiter,
  postChatMessage,
);

router.post(
  "/:id/predictions",
  requireSameOrigin,
  authenticateToken,
  requireRole("fan"),
  createPrediction,
);
router.get("/:id/predictions/me", authenticateToken, getMyPredictions);
router.get("/:id/leaderboard", getLeaderboard);

module.exports = router;
