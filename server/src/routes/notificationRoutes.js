const express = require("express");
const { authenticateToken, requireSameOrigin } = require("../middleware/auth");
const pushNotificationService = require("../services/pushNotificationService");

const router = express.Router();

router.get("/status", authenticateToken, async (req, res) => {
  try {
    const matchId =
      typeof req.query.matchId === "string" && req.query.matchId.trim()
        ? req.query.matchId.trim()
        : undefined;
    const status = await pushNotificationService.getUserNotificationStatus({
      userId: req.user.id,
      matchId,
    });
    return res.status(200).json({ success: true, notifications: status });
  } catch (error) {
    console.error("[Notifications] Status error:", error?.name || "Error");
    return res.status(500).json({
      success: false,
      message: "Unable to load notification preferences.",
    });
  }
});

router.post("/subscribe", requireSameOrigin, authenticateToken, async (req, res) => {
  try {
    const { subscription, matchId, allMatches } = req.body || {};
    const result = await pushNotificationService.subscribeUser({
      userId: req.user.id,
      subscription,
      matchId,
      allMatches: Boolean(allMatches),
      userAgent: req.get("user-agent") || "",
    });
    return res.status(200).json({ success: true, subscription: result });
  } catch (error) {
    if (error?.status === 400) {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error("[Notifications] Subscribe error:", error?.name || "Error");
    return res.status(500).json({
      success: false,
      message: "Unable to save notification subscription.",
    });
  }
});

router.post(
  "/unsubscribe",
  requireSameOrigin,
  authenticateToken,
  async (req, res) => {
    try {
      const { endpoint, matchId } = req.body || {};
      const result = await pushNotificationService.unsubscribeUser({
        userId: req.user.id,
        endpoint,
        matchId,
      });
      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      if (error?.status === 400) {
        return res.status(400).json({ success: false, message: error.message });
      }
      console.error("[Notifications] Unsubscribe error:", error?.name || "Error");
      return res.status(500).json({
        success: false,
        message: "Unable to update notification subscription.",
      });
    }
  },
);

module.exports = router;
