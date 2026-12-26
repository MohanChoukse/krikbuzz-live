const webPush = require("web-push");
const NotificationDelivery = require("../models/NotificationDelivery");
const PushSubscription = require("../models/PushSubscription");

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function getVapidConfig() {
  const publicKey = (process.env.VAPID_PUBLIC_KEY || "").trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY || "").trim();
  const subject = (
    process.env.VAPID_SUBJECT || "mailto:notifications@krikbuzz.local"
  ).trim();

  const configured = Boolean(publicKey && privateKey && subject);
  return { configured, publicKey, privateKey, subject };
}

function isValidSubscriptionPayload(subscription) {
  if (!subscription || typeof subscription !== "object") {
    return false;
  }
  if (typeof subscription.endpoint !== "string" || !subscription.endpoint.trim()) {
    return false;
  }
  try {
    const parsed = new URL(subscription.endpoint.trim());
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost") {
      return false;
    }
  } catch {
    return false;
  }

  const keys = subscription.keys;
  if (!keys || typeof keys !== "object") {
    return false;
  }
  if (typeof keys.p256dh !== "string" || keys.p256dh.trim().length < 8) {
    return false;
  }
  if (typeof keys.auth !== "string" || keys.auth.trim().length < 4) {
    return false;
  }
  return true;
}

function createPushNotificationService({
  pushClient = webPush,
  SubscriptionModel = PushSubscription,
  DeliveryModel = NotificationDelivery,
  vapidConfigProvider = getVapidConfig,
} = {}) {
  let configuredSignature = null;

  function ensurePushClientConfigured() {
    const cfg = vapidConfigProvider();
    if (!cfg.configured) {
      return { configured: false, publicKey: null };
    }
    const sig = `${cfg.subject}|${cfg.publicKey}`;
    if (configuredSignature !== sig && typeof pushClient.setVapidDetails === "function") {
      pushClient.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
      configuredSignature = sig;
    }
    return { configured: true, publicKey: cfg.publicKey };
  }

  async function subscribeUser({
    userId,
    subscription,
    matchId,
    allMatches = false,
    userAgent = "",
  }) {
    if (!isValidSubscriptionPayload(subscription)) {
      const error = new Error("Invalid push subscription payload.");
      error.status = 400;
      throw error;
    }
    if (matchId !== undefined && matchId !== null && !MATCH_ID_PATTERN.test(String(matchId))) {
      const error = new Error("Invalid match ID.");
      error.status = 400;
      throw error;
    }

    const endpoint = subscription.endpoint.trim();
    const update = {
      $set: {
        keys: {
          p256dh: subscription.keys.p256dh.trim(),
          auth: subscription.keys.auth.trim(),
        },
        userAgent: String(userAgent || "").slice(0, 200),
      },
    };
    if (allMatches) {
      update.$set.allMatches = true;
    }
    if (matchId) {
      update.$addToSet = { matchIds: String(matchId) };
    }

    const doc = await SubscriptionModel.findOneAndUpdate(
      { userId, endpoint },
      update,
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );

    return {
      id: String(doc._id),
      matchIds: doc.matchIds || [],
      allMatches: Boolean(doc.allMatches),
      endpointHost: new URL(endpoint).host,
    };
  }

  async function unsubscribeUser({ userId, endpoint, matchId }) {
    if (endpoint !== undefined && endpoint !== null && typeof endpoint !== "string") {
      const error = new Error("Invalid endpoint.");
      error.status = 400;
      throw error;
    }
    if (matchId !== undefined && matchId !== null && !MATCH_ID_PATTERN.test(String(matchId))) {
      const error = new Error("Invalid match ID.");
      error.status = 400;
      throw error;
    }

    const filter = { userId };
    if (endpoint && endpoint.trim()) {
      filter.endpoint = endpoint.trim();
    }

    if (matchId) {
      await SubscriptionModel.updateMany(filter, {
        $pull: { matchIds: String(matchId) },
      });
      const cleanup = await SubscriptionModel.deleteMany({
        ...filter,
        allMatches: false,
        matchIds: { $size: 0 },
      });
      return { removedCount: cleanup.deletedCount || 0 };
    }

    const deleted = await SubscriptionModel.deleteMany(filter);
    return { removedCount: deleted.deletedCount || 0 };
  }

  async function getUserNotificationStatus({ userId, matchId }) {
    const { configured, publicKey } = ensurePushClientConfigured();
    const docs = await SubscriptionModel.find({ userId })
      .select("matchIds allMatches")
      .lean();

    const matchSet = new Set();
    let allMatches = false;
    for (const doc of docs) {
      if (doc.allMatches) allMatches = true;
      for (const id of doc.matchIds || []) {
        matchSet.add(id);
      }
    }

    const subscribed = docs.length > 0;
    const subscribedToMatch = matchId
      ? subscribed && (allMatches || matchSet.has(String(matchId)))
      : subscribed;

    return {
      configured,
      publicKey: configured ? publicKey : null,
      subscribed,
      deviceCount: docs.length,
      allMatches,
      matchIds: [...matchSet],
      subscribedToMatch,
    };
  }

  async function dispatchMatchEventNotification({
    eventKey,
    matchId,
    eventType,
    title,
    body,
    url,
  }) {
    const { configured } = ensurePushClientConfigured();
    if (!configured) {
      return { skipped: true, reason: "not_configured", sentCount: 0, failedCount: 0 };
    }

    try {
      await DeliveryModel.create({
        eventKey,
        matchId,
        eventType,
        status: "pending",
      });
    } catch (error) {
      if (error?.code === 11000) {
        return { skipped: true, reason: "duplicate_event", sentCount: 0, failedCount: 0 };
      }
      throw error;
    }

    const subscriptions = await SubscriptionModel.find({
      $or: [{ allMatches: true }, { matchIds: matchId }],
    }).lean();

    if (subscriptions.length === 0) {
      await DeliveryModel.updateOne(
        { eventKey },
        { $set: { status: "sent", sentCount: 0, failedCount: 0 } },
      );
      return { skipped: false, sentCount: 0, failedCount: 0 };
    }

    const payload = JSON.stringify({
      title,
      body,
      url: url || `/matches/${encodeURIComponent(matchId)}`,
      tag: eventKey,
      matchId,
      eventType,
    });

    let sentCount = 0;
    let failedCount = 0;
    const expiredEndpoints = [];

    const results = await Promise.allSettled(
      subscriptions.map((sub) =>
        pushClient.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: sub.keys,
          },
          payload,
        ),
      ),
    );

    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        sentCount += 1;
        return;
      }
      failedCount += 1;
      const statusCode = result.reason?.statusCode;
      if (statusCode === 404 || statusCode === 410) {
        expiredEndpoints.push(subscriptions[index].endpoint);
      }
    });

    if (expiredEndpoints.length > 0) {
      await SubscriptionModel.deleteMany({
        endpoint: { $in: expiredEndpoints },
      });
    }

    await DeliveryModel.updateOne(
      { eventKey },
      {
        $set: {
          status: sentCount > 0 || failedCount === 0 ? "sent" : "failed",
          sentCount,
          failedCount,
        },
      },
    );

    return {
      skipped: false,
      sentCount,
      failedCount,
      expiredRemoved: expiredEndpoints.length,
    };
  }

  async function handleBallPersisted({ ball, match, cycleStarted }) {
    if (!ball || !match) return;
    const matchId = match.matchId || ball.matchId;
    const title = match.title || matchId;
    const cycle = ball.cycleNumber ?? match.cycleNumber ?? 1;
    const url = `/matches/${encodeURIComponent(matchId)}`;

    try {
      if (cycleStarted) {
        if (cycleStarted.previousCycleNumber) {
          const prevResult = cycleStarted.previousCycleResult
            ? ` Result: ${cycleStarted.previousCycleResult}`
            : "";
          await dispatchMatchEventNotification({
            eventKey: `match_completed:${matchId}:c${cycleStarted.previousCycleNumber}`,
            matchId,
            eventType: "match_completed",
            title: `${title} — Match Completed`,
            body: `Match completed.${prevResult} Check the final score and result.`,
            url,
          });
        }
        await dispatchMatchEventNotification({
          eventKey: `match_started:${matchId}:c${cycleStarted.cycleNumber}`,
          matchId,
          eventType: "match_started",
          title: `${title} — Match Started`,
          body: "The match is live now. Follow every ball on Krikbuzz.",
          url,
        });
        return;
      }

      if (match.status === "completed") {
        const resultText = match.result ? ` ${match.result}` : "";
        await dispatchMatchEventNotification({
          eventKey: `match_completed:${matchId}:c${cycle}`,
          matchId,
          eventType: "match_completed",
          title: `${title} — Match Completed`,
          body: `Match completed (${match.score}/${match.wickets} in ${match.overs} ov).${resultText}`,
          url,
        });
        return;
      }

      if (
        ball.innings === 1 &&
        match.firstInningsScore !== null &&
        match.firstInningsScore !== undefined &&
        match.target !== null &&
        match.target !== undefined
      ) {
        await dispatchMatchEventNotification({
          eventKey: `innings_completed:${matchId}:c${cycle}:i1`,
          matchId,
          eventType: "innings_completed",
          title: `${title} — Innings Completed`,
          body: `First innings complete (${match.firstInningsScore} runs). Target set: ${match.target}.`,
          url,
        });
      }

      if (ball.wicket) {
        const wicketLabel =
          ball.wicketType && ball.wicketType !== "none"
            ? ` (${ball.wicketType})`
            : "";
        await dispatchMatchEventNotification({
          eventKey: `wicket:${matchId}:c${cycle}:s${ball.seq}`,
          matchId,
          eventType: "wicket",
          title: `OUT! Wicket in ${title}`,
          body: `OUT! A big wicket${wicketLabel} has fallen. Score: ${match.score}/${match.wickets} (${match.overs} ov).`,
          url,
        });
      }
    } catch (error) {
      console.error(
        `[PushNotifications:${matchId}] Dispatch error:`,
        error?.name || "Error",
      );
    }
  }

  return {
    subscribeUser,
    unsubscribeUser,
    getUserNotificationStatus,
    dispatchMatchEventNotification,
    handleBallPersisted,
    isConfigured: () => ensurePushClientConfigured().configured,
  };
}

const pushNotificationService = createPushNotificationService();

module.exports = {
  ...pushNotificationService,
  createPushNotificationService,
  getVapidConfig,
  isValidSubscriptionPayload,
};
