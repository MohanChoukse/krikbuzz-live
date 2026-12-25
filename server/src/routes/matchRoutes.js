const express = require("express");
const {
  askMatch,
  generateSummary,
  getCommentary,
  getSummaries,
} = require("../controllers/aiController");
const {
  createPrediction,
  getChatMessages,
  getLeaderboard,
  getMyPredictions,
  postChatMessage,
} = require("../controllers/communityController");
const {
  createMatch,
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
router.post(
  "/",
  requireSameOrigin,
  authenticateToken,
  requireRole("admin"),
  createMatch,
);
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

router.get("/:id/commentary", getCommentary);
router.post("/:id/ask", requireSameOrigin, authenticateToken, askMatch);
router.get("/:id/summaries", getSummaries);
router.post(
  "/:id/summaries/generate",
  requireSameOrigin,
  authenticateToken,
  requireRole("admin"),
  generateSummary,
);

module.exports = router;
