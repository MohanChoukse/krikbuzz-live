require("dotenv").config();

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const test = require("node:test");
const mongoose = require("mongoose");
const app = require("../src/app");
const connectDB = require("../src/config/db");
const NotificationDelivery = require("../src/models/NotificationDelivery");
const PushSubscription = require("../src/models/PushSubscription");
const User = require("../src/models/User");
const {
  createPushNotificationService,
} = require("../src/services/pushNotificationService");
const { createAuthToken } = require("../src/utils/auth");

const TEST_MATCH_ID = `push_test_${crypto.randomBytes(4).toString("hex")}`;

function startTestServer() {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("Push Notifications: subscription APIs, isolation, wicket dispatch, dedup, and 410 cleanup", async (t) => {
  await connectDB();
  const server = await startTestServer();
  const createdUserIds = [];

  t.after(async () => {
    await PushSubscription.deleteMany({ userId: { $in: createdUserIds } });
    await NotificationDelivery.deleteMany({ matchId: TEST_MATCH_ID });
    await User.deleteMany({ _id: { $in: createdUserIds } });
    await server.close();
    await mongoose.disconnect();
  });

  const userA = await User.create({
    name: "Push User A",
    email: `push_a_${Date.now()}@example.com`,
    passwordHash: "hash-not-used",
    role: "fan",
  });
  const userB = await User.create({
    name: "Push User B",
    email: `push_b_${Date.now()}@example.com`,
    passwordHash: "hash-not-used",
    role: "fan",
  });
  createdUserIds.push(userA._id, userB._id);

  const tokenA = createAuthToken(userA._id);
  const tokenB = createAuthToken(userB._id);

  await t.test("unauthenticated requests return 401", async () => {
    const res = await fetch(`${server.baseUrl}/api/notifications/status`);
    assert.equal(res.status, 401);
  });

  await t.test("invalid subscription payload returns 400", async () => {
    const res = await fetch(`${server.baseUrl}/api/notifications/subscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ subscription: { endpoint: "not-a-url" } }),
    });
    assert.equal(res.status, 400);
  });

  const sub1 = {
    endpoint: `https://push.example.com/device-1-${TEST_MATCH_ID}`,
    keys: { p256dh: "p256dh-key-device-1", auth: "auth-key-1" },
  };
  const sub2 = {
    endpoint: `https://push.example.com/device-2-${TEST_MATCH_ID}`,
    keys: { p256dh: "p256dh-key-device-2", auth: "auth-key-2" },
  };

  await t.test("supports subscribe, duplicate upsert, multiple devices, and user isolation", async () => {
    const r1 = await fetch(`${server.baseUrl}/api/notifications/subscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ subscription: sub1, matchId: TEST_MATCH_ID }),
    });
    assert.equal(r1.status, 200);

    // Duplicate subscribe on same device updates without error or duplicate docs.
    const r1Dup = await fetch(`${server.baseUrl}/api/notifications/subscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ subscription: sub1, matchId: TEST_MATCH_ID }),
    });
    assert.equal(r1Dup.status, 200);

    // Second device for User A.
    const r2 = await fetch(`${server.baseUrl}/api/notifications/subscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ subscription: sub2, matchId: TEST_MATCH_ID }),
    });
    assert.equal(r2.status, 200);

    const statusA = await fetch(
      `${server.baseUrl}/api/notifications/status?matchId=${TEST_MATCH_ID}`,
      { headers: { Authorization: `Bearer ${tokenA}` } },
    ).then((r) => r.json());
    assert.equal(statusA.notifications.subscribed, true);
    assert.equal(statusA.notifications.deviceCount, 2);
    assert.equal(statusA.notifications.subscribedToMatch, true);

    // User B cannot see or unsubscribe User A's device.
    const statusB = await fetch(
      `${server.baseUrl}/api/notifications/status?matchId=${TEST_MATCH_ID}`,
      { headers: { Authorization: `Bearer ${tokenB}` } },
    ).then((r) => r.json());
    assert.equal(statusB.notifications.subscribed, false);
    assert.equal(statusB.notifications.deviceCount, 0);

    await fetch(`${server.baseUrl}/api/notifications/unsubscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenB}`,
      },
      body: JSON.stringify({ endpoint: sub1.endpoint }),
    });

    const countStillTwo = await PushSubscription.countDocuments({
      userId: userA._id,
    });
    assert.equal(countStillTwo, 2);
  });

  await t.test("wicket notification dispatches once, deduplicates retries, handles failures, and removes 410 expired subscriptions", async () => {
    const sentPayloads = [];
    const mockPushClient = {
      setVapidDetails: () => {},
      sendNotification: async (sub, payload) => {
        if (sub.endpoint === sub2.endpoint) {
          const err = new Error("Gone");
          err.statusCode = 410;
          throw err;
        }
        sentPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      },
    };

    const service = createPushNotificationService({
      pushClient: mockPushClient,
      vapidConfigProvider: () => ({
        configured: true,
        publicKey: "test-public-key",
        privateKey: "test-private-key",
        subject: "mailto:test@krikbuzz.local",
      }),
    });

    const ball = {
      matchId: TEST_MATCH_ID,
      cycleNumber: 1,
      seq: 12,
      innings: 1,
      wicket: true,
      wicketType: "bowled",
    };
    const match = {
      matchId: TEST_MATCH_ID,
      title: "India vs Australia",
      status: "live",
      score: 42,
      wickets: 2,
      overs: "5.2",
    };

    await service.handleBallPersisted({ ball, match });
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].payload.eventType, "wicket");
    assert.match(sentPayloads[0].payload.body, /42\/2/);

    // Expired sub2 (410) must be removed from MongoDB.
    const remainingSubs = await PushSubscription.find({ userId: userA._id }).lean();
    assert.equal(remainingSubs.length, 1);
    assert.equal(remainingSubs[0].endpoint, sub1.endpoint);

    // Retrying the exact same wicket event must be deduplicated.
    await service.handleBallPersisted({ ball, match });
    assert.equal(sentPayloads.length, 1);
  });

  await t.test("unconfigured VAPID keys skip safely without crashing", async () => {
    const service = createPushNotificationService({
      vapidConfigProvider: () => ({
        configured: false,
        publicKey: "",
        privateKey: "",
        subject: "",
      }),
    });
    const res = await service.dispatchMatchEventNotification({
      eventKey: `test_unconfigured_${TEST_MATCH_ID}`,
      matchId: TEST_MATCH_ID,
      eventType: "match_started",
      title: "Test",
      body: "Test",
      url: `/matches/${TEST_MATCH_ID}`,
    });
    assert.equal(res.skipped, true);
    assert.equal(res.reason, "not_configured");
  });

  await t.test("unsubscribe removes remaining subscription for User A", async () => {
    const res = await fetch(`${server.baseUrl}/api/notifications/unsubscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ matchId: TEST_MATCH_ID }),
    });
    assert.equal(res.status, 200);
    const remaining = await PushSubscription.countDocuments({ userId: userA._id });
    assert.equal(remaining, 0);
  });
});
