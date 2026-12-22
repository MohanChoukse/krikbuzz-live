const express = require("express");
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

module.exports = router;
