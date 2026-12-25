# Krikbuzz Live — Architecture & Real-Time Delivery

This document describes the WebSocket delivery architecture, monotonic ball sequence guarantees, race-safe reconnection/replay algorithm, and operational safeguards implemented in Krikbuzz Live.

## High-Level Flow

```text
SimulatorService (3s interval, serialized per match)
        │
        ▼
matchService.generateAndPersistNextBall()
  1. Calculate over/ball from scoringService
  2. Atomically allocate seq via SequenceCounter ($inc)
  3. Persist Ball document (unique index: { matchId, seq })
  4. Recalculate & persist Match snapshot via scoringService
        │
        ▼  (ONLY after MongoDB writes succeed)
websocketService.publishBall(ball, matchSnapshot)
        │
        ▼
Standard WebSocketServer (/ws on the shared Node http.Server)
        │
        ▼
React MatchCentrePage + useMatchWebSocket + MatchWebSocketController
  - Validates event schema
  - Deduplicates seq <= lastProcessedSeq
  - Detects gaps (seq > lastProcessedSeq + 1) and recovers via REST replay
  - Updates scoreboard from server-computed matchSnapshot
```

No Socket.IO or polling fallback loop is used. The single Node `http.Server` hosts both Express REST routes (`/api/*`) and the `ws` WebSocket endpoint (`/ws`).

---

## WebSocket Endpoint & Query Parameters

- **Development:** `ws://localhost:5000/ws?matchId=demo&since=0`
- **Production (HTTPS):** `wss://<host>/ws?matchId=<id>&since=<lastSeq>`

| Parameter | Required | Validation | Notes |
| --- | --- | --- | --- |
| `matchId` | Yes | `/^[a-zA-Z0-9_-]{1,64}$/` | Must reference an existing match in MongoDB |
| `since` | No | Non-negative safe integer (default `0`) | Client's last successfully processed `seq` |

### Close Codes

| Code | Meaning |
| --- | --- |
| `1000` | Normal close (unmount or test shutdown) |
| `1001` | Server shutting down gracefully |
| `1008` | Invalid or missing `matchId` or `since` query parameter |
| `1011` | Unexpected internal replay failure (client should reconnect) |
| `1013` | Backpressure / replay buffer limit exceeded (slow client disconnected safely) |
| `4404` | Match not found |

---

## Ball Event Format

Every live and replayed WebSocket message uses a canonical JSON format derived from the existing `Ball` Mongoose model:

```json
{
  "type": "ball",
  "seq": 101,
  "matchId": "demo",
  "innings": 1,
  "over": 5,
  "ball": 2,
  "batter": "Virat Kohli",
  "bowler": "Mitchell Starc",
  "runs": 4,
  "extras": 0,
  "extraType": "none",
  "wicket": false,
  "wicketType": null,
  "legalDelivery": true,
  "totalRuns": 4,
  "summary": "Four!",
  "timestamp": "2026-12-23T01:20:00.000Z",
  "matchSnapshot": {
    "matchId": "demo",
    "status": "live",
    "currentInnings": 1,
    "score": 45,
    "batRuns": 42,
    "wickets": 1,
    "legalBalls": 32,
    "totalDeliveries": 34,
    "currentOver": "5.2",
    "currentRunRate": 8.44,
    "extras": { "total": 3, "wides": 2, "noBalls": 1, "byes": 0, "legByes": 0 },
    "battingTeam": "India",
    "bowlingTeam": "Australia",
    "currentBatsman": "Virat Kohli",
    "nonStriker": "Rohit Sharma",
    "currentBowler": "Mitchell Starc",
    "lastSeq": 101,
    "updatedAt": "2026-12-23T01:20:00.000Z"
  }
}
```

- Live events broadcast immediately after persistence include `matchSnapshot` (computed exclusively by `scoringService`) so the frontend updates the scoreboard without duplicating scoring math in React.
- Historical replay events read directly from MongoDB omit `matchSnapshot`; the frontend performs a single debounced `GET /api/matches/:id` sync to refresh the authoritative scoreboard.

---

## Sequence-Number Behavior

- Each match has a dedicated atomic counter in the `SequenceCounter` collection (`_id: "ball_seq:<matchId>"`).
- `getNextSequence(matchId)` atomically executes `findOneAndUpdate(..., { $inc: { seq: 1 } }, { upsert: true })`. The first ball receives `seq = 1`.
- The `Ball` collection enforces a unique compound index `{ matchId: 1, seq: 1 }` and an innings query index `{ matchId: 1, innings: 1, seq: 1 }`.
- On server startup, `ensureDemoMatch()` runs `syncSequenceFloor()` using `$max` against the highest persisted `Ball.seq`, guaranteeing sequences never reset after a restart.

---

## Race-Safe Reconnection & Replay Algorithm

A naive "fetch missed balls, then subscribe" approach can lose balls persisted between the DB query and subscription. `server/src/services/websocketService.js` implements a strict 6-step protocol:

1. **Step A — Subscribe first:** Immediately register the connection in `subscribers.get(matchId)` with `mode = "replaying"`, an empty `replayBuffer`, and `lastSentSeq = since`. Any newly persisted ball arriving during replay is buffered instead of sent directly.
2. **Step B — Capture persisted high-water mark:** Query MongoDB for the highest persisted `seq` for `matchId` (`highWaterMark`).
3. **Step C — Paginated fetch:** While `cursor < highWaterMark`, query MongoDB for `{ matchId, seq: { $gt: cursor, $lte: highWaterMark } }` sorted ascending by `seq`, capped at `replayPageSize` (default `200`).
4. **Step D — Send replay:** Stream each replayed ball in ascending order, skipping any `seq <= lastSentSeq`, updating `lastSentSeq` after each send.
5. **Step E — Atomic buffer flush:** Synchronously (with no `await` inside the flush block) sort `replayBuffer` ascending by `seq`, drop any event with `seq <= highWaterMark` or `seq <= lastSentSeq`, and send the remaining events in order.
6. **Step F — Transition to live:** Flip `mode = "live"`. Subsequent calls to `publishBall()` send directly when `event.seq > lastSentSeq`.

### Why No Ball Is Lost or Duplicated

- **Event arrives before `highWaterMark` capture:** Buffered in Step A, also included in `highWaterMark` replay (Steps C–D). Step E discards the duplicate because `seq <= highWaterMark` and `seq <= lastSentSeq`.
- **Event arrives during replay (after `highWaterMark`):** Not in the DB replay range, buffered in Step A, flushed in Step E in ascending order.
- **Same event appears in both replay and buffer:** Sent once during Step D; skipped in Step E.
- **Multiple out-of-order buffered events:** Sorted by `seq` ascending before flushing.
- **No missed balls (`since >= highWaterMark`):** Replay loop does not query pages; `lastSentSeq` stays at `since` (preventing stale replays when ahead of DB).
- **Client disconnects mid-replay:** `close` listener marks `mode = "closed"`, clears `replayBuffer`, removes the client from `subscribers`, and replay exits on the next check.

---

## Frontend Reconnection, Deduplication & Gap Recovery

`client/src/lib/matchWebSocketClient.ts` (wrapped by `useMatchWebSocket.ts`) manages native browser WebSocket state:

- **URL generation:** Uses `VITE_WS_URL` if provided; otherwise converts `VITE_API_URL` (`http:` → `ws:`, `https:` → `wss:`) or derives from `window.location` in production, always upgrading to `wss://` on HTTPS.
- **Exponential backoff:** `1s → 2s → 4s → 8s → 16s → 30s` (max). Resets to `1s` after a connection stays open stably for `5s`.
- **Single loop & unmount cleanup:** Prevents parallel sockets or reconnect timers; `dispose()` closes the socket cleanly and blocks further reconnects.
- **Deduplication & gap recovery:**
  - `seq <= lastProcessedSeq`: ignored.
  - `seq === lastProcessedSeq + 1`: processed immediately.
  - `seq > lastProcessedSeq + 1`: buffered while `recoverMissingBalls(lastProcessedSeq)` fetches missing balls via paginated `GET /api/matches/:id/balls?since=<lastProcessedSeq>`. Recovered balls and buffered events are flushed contiguously in ascending order.
- **Connection indicator:** Reflects live socket state (`LIVE · Connected`, `Connecting...`, `Reconnecting...`, `Connection error`, `Disconnected`) and never shows `LIVE` when disconnected.

---

## Heartbeat, Backpressure & Error Handling

- **Ping/Pong heartbeat:** Runs every `30s` (unref'd timer). Clients failing to answer a ping before the next sweep are terminated and removed.
- **Payload limit:** Incoming client frames capped at `16 KiB`.
- **Slow-client backpressure:** Before sending, if `ws.bufferedAmount > 1 MiB` (or if `replayBuffer.length >= 500` during replay), the slow client is cleanly closed with `1013` so it can reconnect and replay without affecting other clients or growing memory unboundedly.
- **Simulator isolation:** `simulatorService.notifyBallPersisted()` wraps WebSocket emission in `try/catch`; broadcast failures never stop simulation. Failed MongoDB writes never trigger broadcasts.
- **Graceful shutdown:** `SIGINT` and `SIGTERM` stop the simulator, clear the listener, close all WebSocket clients with `1001`, close the HTTP server, and disconnect MongoDB.

---

## Testing WebSockets Locally

### Native Browser Example

```js
const ws = new WebSocket('ws://localhost:5000/ws?matchId=demo&since=0')

ws.onopen = () => console.log('Connected')
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data)
  if (msg.type === 'ball') {
    console.log(`seq=${msg.seq} ${msg.over}.${msg.ball} ${msg.summary}`)
  }
}
ws.onclose = (event) => console.log('Closed:', event.code, event.reason)
```

### Automated Tests

- Backend (auth, scoring, match APIs, WebSocket validation, live broadcast, isolation, heartbeat, backpressure, shutdown, deterministic replay race-condition tests, chat, rate limiting, mocked AI moderation, predictions, scoring, and leaderboard):
  ```powershell
  cd server
  npm test
  ```
- Frontend WebSocket controller unit tests (URL builder, HTTPS `wss://` upgrade, payload validation, dedupe, gap recovery, backoff, dispose, auxiliary events):
  ```powershell
  cd client
  node --test test/matchWebSocketClient.test.ts
  ```

---

## Fan Chat, Rate Limiting, AI Moderation, Predictions & Leaderboard

### New MongoDB Models

- **`ChatMessage`**: `{ matchId, userId, username, message (1..500 trimmed), createdAt }` with index `{ matchId: 1, createdAt: -1 }`.
- **`Prediction`**: `{ matchId, userId, username, innings, over (0-based matching Ball.over), bucket ("0-5" | "6-10" | "11+"), scored, actualRuns, actualBucket, pointsAwarded (0 | 3 | 10), isExact, scoredAt, timestamps }`. Unique compound index `{ matchId: 1, userId: 1, innings: 1, over: 1 }` prevents duplicate predictions even under concurrent submissions.

### Chat Flow, Rate Limiting & AI Moderation

1. `POST /api/matches/:id/chat` enforces `requireSameOrigin` → `authenticateToken` → `requireRole("fan")` → `chatRateLimiter` (5 messages per 10s per `req.user.id`, HTTP `429` with `Retry-After`) → message validation (`400`) → match existence (`404`) → Gemini AI moderation (`moderationService.js`) → MongoDB save (`201`) → `chat_message` broadcast on the existing `/ws` socket.
2. **Moderation behavior:** Uses the dedicated `CHAT_MODERATION_GEMINI_API_KEY` through the centralized Gemini HTTP client. Blocked content returns HTTP `422` and is never saved. Provider errors/timeouts/missing keys fail closed safely with HTTP `503` without crashing the backend or persisting unmoderated messages.
3. **In-memory rate limiter limitation:** `ChatRateLimiter` tracks sliding windows in process memory. For multiple backend instances behind a load balancer, replace its `Map` with a shared Redis store (e.g., sorted-set sliding window or Lua script keyed by `chat_rl:<userId>`).
4. **AI health and quota isolation:** `GET /api/ai/status?module=commentary|ask_match|chat_moderation|match_summary` reports the selected module's safe health/configuration status without making a provider request. The no-parameter route remains Commentary status. Modules share cooldowns only when configured with the same quota group; configure different groups only after verifying that the credentials belong to independent Google projects.
5. **Ask Match deterministic answers:** Current score, run rate, wickets, boundary counts, batting players/team, and current bowler/team are answered from stored match data without a Gemini request when those facts are available.

### Next-Over Predictions & Scoring

- **Over numbering:** Strictly **0-based** across backend APIs, MongoDB `Prediction`, `Ball.over`, and frontend payloads (`over: 0` = first over `0.1–0.6`, displayed in the UI as `Over 1 (0.0–1.0)`).
- **Locking:** Server rejects predictions when `innings < match.currentInnings`, `over < completedOvers`, or **any** `Ball` document exists for `{ matchId, innings, over }` (including a wide or no-ball).
- **Scoring trigger:** On the 6th legal delivery of an over (`ball.legalDelivery && ball.ball === 6`), `server.js` invokes `scoreCompletedOver(matchId, innings, over)` and broadcasts `leaderboard_updated` over the existing `/ws` socket.
- **Rules:** Delegates to `scoringService.calculateInningsScore()` so total runs include extras and incomplete overs with wides/no-balls are never scored. Exact bucket = **10 pts**, adjacent bucket (`0-5`↔`6-10`, `6-10`↔`11+`) = **3 pts**, non-adjacent (`0-5`↔`11+`) = **0 pts**.
- **Idempotency:** Each prediction is updated with filter `{ _id, scored: false }`, guaranteeing points are never awarded twice.

### Leaderboard Calculation

`GET /api/matches/:id/leaderboard` aggregates persisted `Prediction` documents scoped strictly to `matchId`:
- Groups by `userId`, sums `totalPoints`, counts `correctPredictions` (`isExact === true`) and `totalPredictions`.
- Ranks descending by `totalPoints`, breaking ties by `correctPredictions` desc → `totalPredictions` asc → `username` asc.
- Projects only `{ rank, userId, username, totalPoints, correctPredictions, totalPredictions }` — never emails, password hashes, JWTs, or roles.

### Required Environment Variables

- `COMMENTARY_GEMINI_API_KEY` and `COMMENTARY_GEMINI_FALLBACK_API_KEY`
- `ASK_MATCH_GEMINI_API_KEY`
- `MATCH_SUMMARY_GEMINI_API_KEY`
- `CHAT_MODERATION_GEMINI_API_KEY`
- Models: `COMMENTARY_GEMINI_MODEL`, `COMMENTARY_GEMINI_FALLBACK_MODEL`, `ASK_MATCH_GEMINI_MODEL`, `MATCH_SUMMARY_GEMINI_MODEL`, `CHAT_MODERATION_GEMINI_MODEL`.
- Quota groups: `COMMENTARY_GEMINI_QUOTA_GROUP`, `COMMENTARY_GEMINI_FALLBACK_QUOTA_GROUP`, `ASK_MATCH_GEMINI_QUOTA_GROUP`, `MATCH_SUMMARY_GEMINI_QUOTA_GROUP`, `CHAT_MODERATION_GEMINI_QUOTA_GROUP`. Keys in one Google project must share a group; key values are never exposed to clients.
- `COMMENTARY_GEMINI_DAILY_REQUEST_BUDGET` (default `250` requests per UTC day per commentary credential; excess balls receive the explicitly labelled rule-based fallback).

---

## Fresh Match Creation & T20 Lifecycle

- `POST /api/matches` (admin-only) delegates to `matchLifecycleService.createAndStartMatch()`:
  - Persists a brand-new T20 match (`currentInnings: 1`, `score: 0/0`, `status: "live"`) with an isolated `SequenceCounter` (`ball_seq:<matchId>`). Existing matches return `409 Conflict` and are never overwritten.
  - **Automatically starts** its simulator immediately after persistence succeeds (unless `startSimulator: false` is explicitly passed) and verifies `simulator.running === true` before returning `201 Created`. Never starts a simulator if DB persistence fails.
- `matchLifecycleService.startMatchSimulator(matchId)` is strictly idempotent: validates match ID (`400`), confirms existence (`404`), rejects completed or legacy `currentInnings > maxInnings` matches (`409 MATCH_COMPLETED`), syncs `SequenceCounter` floor via `$max`, and ensures at most one active loop per match.
- **Server restart recovery (`recoverLiveMatchSimulators()`):** After MongoDB connects on startup, queries `{ status: "live" }`, skips ineligible/legacy matches (`currentInnings > maxInnings`), sweeps any pending completed overs idempotently, and resumes each valid live match simulator once. Concurrent recovery calls share a single in-flight pass, and per-match failures are isolated without crashing the server.
- `matchService.generateAndPersistNextBall()` enforces T20 rules:
  - Maximum `2` innings (`maxInnings = 2`) and `20` overs per innings (`maxOvers = 20`, `120` legal balls).
  - An innings ends at `10` wickets, `20` completed overs, or when the chasing team reaches `target` (`firstInningsScore + 1`) in innings `2`.
  - When innings `2` ends, `status` becomes `"completed"`, `result` is stored, the simulator stops permanently, no further balls broadcast, and both predictions and simulate `start`/`step` return `409 MATCH_COMPLETED`.
  - Legacy matches already past `maxInnings` (such as historical `demo`) are marked `"completed"` safely without deleting balls, chat, or predictions.

---

## AI Ball-by-Ball Commentary (Async Queue)

- Model: **`Commentary`** (`matchId`, `ballId`, `seq`, `innings`, `over`, `ball`, `text`, `status`: `pending | processing | completed | failed`, `attempts`, `errorCode`, `generatedAt`, timestamps). Unique indexes on `{ matchId: 1, seq: 1 }` and `{ matchId: 1, ballId: 1 }`.
- Queue: `commentaryService.js` runs an in-process FIFO queue (`maxConcurrency = 2`, `maxQueueSize = 200`, `maxAttempts = 3` with backoff `[600, 1800, 4000]ms` for retryable failures only).
- Non-blocking guarantee: `enqueueBall()` returns immediately via `setImmediate` after `websocketService.publishBall()`. Gemini latency or outages never block persistence, scoring, simulation, or ball broadcasting.
- Auxiliary WS event: `{ type: "commentary", matchId, seq, innings, over, ball, text, status, generatedAt }` published via `publishEvent()` — never increments ball `seq` and never enters replay buffers.
- Historical balls are **not** auto-queued on server restart.

---

## Ask the Match (Grounded AI Assistant)

- `POST /api/matches/:id/ask` (authenticated, same-origin, `question` 1–300 chars) loads the selected match and current innings deliveries (`limit 500`), calculates deterministic cricket stats via `scoringService` (`score`, `wickets`, `overs`, `legalBalls`, `runRate`, `extras`, `boundaries`, `currentPartnership`, `previousCompletedOver`, `lastBall`, `topScorer`, `topBowler`, `currentBatsman`, `currentBowler`, and innings-2 chase math).
- Deterministic guards refuse prompt injection/secret probes, personal-information requests, missing player data, missing completed overs, and missing chase targets without calling Gemini.
- Gemini receives structured verified JSON context + strict `systemInstruction` treating `<question>` as untrusted input. Provider failures/timeouts return clean `503` without fabricating answers or leaking secrets.
