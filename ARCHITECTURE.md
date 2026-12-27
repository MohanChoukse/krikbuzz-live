# Krikbuzz Live Architecture

## 1. System Overview

Krikbuzz Live has a React/TypeScript/Vite frontend and a Node.js/Express backend. Express serves REST routes while the same Node HTTP server hosts a `ws` WebSocket server at `/ws`.

- **React frontend:** match dashboard, public match centre, fan chat and predictions, Ask the Match, admin dashboard, PWA UI, and Web Push controls.
- **Express API:** authentication, match and ball reads, match simulation, chat, predictions, leaderboards, AI features, notifications, and admin controls.
- **MongoDB:** durable match, delivery, community, commentary, notification, token-revocation, AI quota, and backfill state.
- **Real-time layer:** native browser WebSocket clients receive persisted ball events and auxiliary events.
- **Simulator:** generates 20-over T20-style deliveries, persists them, updates match state, broadcasts balls, enqueues commentary, and triggers prediction scoring and milestone summaries.
- **AI services:** Gemini-backed commentary, moderation, Ask the Match, and summaries; Groq/OpenRouter-compatible commentary providers are supported for commentary routing.

## 2. Architecture Diagram

```mermaid
flowchart LR
    UI[React frontend]
    API[Express REST API]
    AUTH[JWT and role middleware]
    WS[WebSocket server /ws]
    DB[(MongoDB and Mongoose)]
    SIM[Match simulator]
    SCORE[Scoring service]
    PRED[Predictions and leaderboard]
    CHAT[Chat and moderation]
    ASK[Ask the Match]
    COMMENTARY[Async commentary queue]
    AI[Gemini / Groq / OpenRouter]
    PUSH[Web Push VAPID]

    UI -->|REST /api| API
    UI -->|cookie or Bearer token| AUTH
    AUTH --> API
    API --> DB
    API --> PRED
    API --> CHAT
    API --> ASK
    API --> PUSH

    UI <-->|matchId and since| WS
    SIM -->|generate and persist| DB
    SIM --> SCORE
    SCORE --> PRED
    SIM -->|publish after persistence| WS
    SIM --> COMMENTARY
    COMMENTARY --> DB
    COMMENTARY --> AI
    COMMENTARY --> WS
    CHAT --> DB
    CHAT --> AI
    ASK --> DB
    ASK --> AI
```

## 3. Repository Structure

```text
krikbuzz-live/
├── client/
│   ├── public/                 PWA assets and service worker
│   ├── src/
│   │   ├── auth/               Auth context, hooks, route access
│   │   ├── components/         Protected routes and match UI
│   │   ├── hooks/              Match WebSocket React hook
│   │   ├── lib/                API, WebSocket, PWA, push, AI clients
│   │   ├── pages/              Login, signup, dashboard, match, admin
│   │   ├── styles/             Match Centre styles
│   │   └── types/              Shared frontend types
│   └── test/                   Native Node frontend tests
├── server/
│   ├── src/
│   │   ├── config/db.js
│   │   ├── controllers/        Match, community, AI controllers
│   │   ├── middleware/auth.js
│   │   ├── models/             Mongoose collections
│   │   ├── routes/             Auth, match, notification routes
│   │   ├── scripts/            Initial admin seed
│   │   ├── services/           Scoring, simulation, AI, replay, chat, push
│   │   ├── app.js
│   │   └── server.js
│   └── test/                   Native Node backend tests
├── README.md
├── ARCHITECTURE.md
└── server/.env.example
```

## 4. Data Model

### Core match data

**`User`**
- Fields: `name`, `email`, `passwordHash` (not selected by normal queries), `role` (`fan` or `admin`), timestamps.
- Unique: lowercase/trimmed `email`.
- Role default: `fan`.

**`Match`**
- Fields: `matchId`, `title`, `format`, `venue`, `teams.home/away`, `status`, `continuousCycles`, `cycleNumber`, `lastCompletedCycleResult`, `maxInnings`, `maxOvers`, `currentInnings`, `firstInningsScore`, `target`, `result`, score fields, wickets, legal balls, over, run rate, extras, batting/bowling team and players, `lastSeq`, timestamps.
- Unique: `matchId`.
- Status values: `upcoming`, `live`, `completed`.

**`Ball`**
- Fields: `matchId`, `seq`, `cycleNumber`, `innings`, `over`, `ball`, batter, bowler, runs, extras, `extraType`, wicket and wicket type, `legalDelivery`, `totalRuns`, timestamp.
- Unique compound index: `{ matchId: 1, seq: 1 }`.
- Query indexes: match/innings/seq and match/cycle/innings/seq.
- Wide and no-ball deliveries are not legal deliveries; `totalRuns` must equal `runs + extras`.

**`SequenceCounter`**
- `_id` is `ball_seq:<matchId>` and `seq` is atomic match-local sequence state.
- `$inc` allocates the next ball sequence; startup synchronizes it against persisted ball/max match sequence.

### Community and predictions

**`ChatMessage`**
- Fields: `matchId`, `userId`, `username`, `message`, `messageType`, created timestamp.
- Message length: 1-500 characters.
- Index: `{ matchId: 1, createdAt: -1 }`.

**`Prediction`**
- Fields: `matchId`, `userId`, `username`, `cycleNumber`, `innings`, `over`, `bucket`, `scored`, `actualRuns`, `actualBucket`, `pointsAwarded`, `isExact`, `scoredAt`, timestamps.
- Buckets: `0-5`, `6-10`, `11+`.
- Unique compound index: match/cycle/user/innings/over.
- Scoring indexes support completed-over lookup and user match queries.

### AI and operational state

**`Commentary`**
- Fields: match/ball/seq/cycle/innings/over/ball, text/fallback text, source, backfill flag, credential label, priority, status, attempts/retries, errors, processing lease/token, timestamps.
- Unique: `{ matchId, seq }` and `{ matchId, ballId }`.
- Status values: `pending`, `processing`, `completed`, `failed`.

**`CommentaryBackfillState`**
- Fields: match, status, cursor sequence, batch size, target count, scanned count, jobs created, lease, error, timestamps.
- Unique: `matchId`.

**`GeminiQuotaState`**
- Persisted credential/quota/model cooldown state and HTTP quota category.
- Unique: credential label/quota group/model.

**`ProviderCooldownState`**
- Persisted commentary provider/model cooldown and key fingerprint state.
- Unique: provider/model.

**`MatchSummary`**
- Fields: match/cycle/milestone, innings, summary/highlights/turning point/top performances, status/provider/model/generated timestamp.
- Unique: match/cycle/milestone.

**`RevokedToken`**
- SHA-256 token digest and expiry.
- Unique token digest; TTL index removes expired revocations.

**`PushSubscription`**
- User, endpoint, VAPID subscription keys, match IDs, all-matches flag, user-agent.
- Unique: user/endpoint.

**`NotificationDelivery`**
- Event key, match, event type, status and sent/failed counts.
- Unique: `eventKey`.

## 5. Authentication and Authorization

Signup and login validate input, hash passwords with bcrypt (12 rounds), and sign a 7-day HS256 JWT with the server `JWT_SECRET`. The login/signup response includes a safe user object and token. The same token is set in the HttpOnly `krikbuzz_session` cookie.

Cookie options:
- Development: `Secure=false`, `SameSite=Lax`.
- Production: `Secure=true`, `SameSite=None`.
- Path: `/`.

REST authentication reads a Bearer token or the cookie and:
1. verifies JWT signature/claims,
2. checks MongoDB for the SHA-256 token revocation digest,
3. reloads the current user and role from MongoDB.

Therefore token revocation and role/user deletion take effect on protected requests. Public signup always creates a fan and ignores requested role fields. Admin users are provisioned from private `ADMIN_*` environment variables or the seed script; existing accounts are never promoted.

Protected/fan/admin routes use server middleware. `/matches/:id/chat` and prediction mutation require fan role. Match creation/simulation and admin AI routes require admin role.

## 6. Live Match Flow

1. An active `MatchSimulatorService` loop calls match generation.
2. Scoring logic calculates the next over/ball and innings state.
3. `SequenceCounter` atomically increments `ball_seq:<matchId>`.
4. `Ball` is inserted with a unique match/sequence constraint.
5. Match snapshot is recalculated and persisted.
6. Live WebSocket `ball` event is published.
7. Commentary is enqueued asynchronously after publication.
8. Milestone summaries and Web Push events are started without blocking simulation.
9. Completed six-legitimate-ball overs score pending predictions.

Ball writes and broadcasts are isolated: broadcast failure does not stop simulation; a failed MongoDB write does not broadcast a ball.

## 7. WebSocket Architecture

### Connection lifecycle

The backend attaches `WebSocketServer` to the shared Node HTTP server with path `/ws`. The URL is:

- Development: `ws://localhost:5000/ws?matchId=<id>&since=<seq>`
- Production: `wss://<host>/ws?matchId=<id>&since=<seq>`

`matchId` is required. `since` is optional and defaults to `0`.

### Event names

The implementation publishes:
- `ball`
- `chat_message`
- `leaderboard_updated`
- `commentary`
- `cycle_started`

Auxiliary events do not increment ball sequences or enter replay buffers.

### Sequence and replay

Each match owns an atomic `_id: ball_seq:<matchId>` counter. A replay connection first subscribes in replay mode, captures the persisted MongoDB high-water sequence, fetches paginated missed balls ascending, and atomically flushes events that arrived concurrently.

The browser:
- ignores `seq <= lastProcessedSeq`,
- processes contiguous `seq`,
- buffers gaps and fetches missing balls through REST,
- and flushes buffered/recovered balls in ascending sequence order.

Reconnect delay is 1, 2, 4, 8, 16, then 30 seconds, resetting after a stable five-second connection.

### Error and backpressure handling

Incoming WebSocket payloads are limited to 16 KiB. Ping/pong runs every 30 seconds. Slow replay/live clients are closed with `1013` when buffered output or replay buffer limits are exceeded. Normal close uses `1000`, shutdown uses `1001`, invalid parameters use `1008`, and not-found uses `4404`.

## 8. AI Architecture

### Ball commentary

Ball commentary uses an in-process FIFO queue backed by MongoDB `Commentary` records. Live commentary jobs are processed with bounded concurrency and retries. Provider attempts can produce primary Gemini, fallback provider, or rule-based results. Live balls are published before commentary work and commentary latency does not block simulation or WebSocket delivery.

Historical balls are not automatically requeued on restart; admins can start bounded backfill with `/api/admin/ai/commentary/backfill`.

### Ask the Match

Ask the Match first validates the question and computes cricket statistics from MongoDB balls and match state. It refuses prompt-injection/secret probes and personal-information requests. Gemini receives structured, verified JSON plus a strict system instruction; provider failures return `503` rather than fabricated answers.

### Moderation

Chat moderation runs deterministic rules before provider moderation. Gemini chat moderation is fail-closed if its key, provider, timeout, or response is unavailable. Rejected content is not persisted or broadcast.

### Match summaries

Match summaries use a dedicated Gemini client and persist unique match/cycle/milestone records. Summary generation is triggered asynchronously for innings and match milestones or by an admin endpoint.

### Failure and quota handling

Gemini modules use separate environment keys, quota groups, priorities, timeout and retry settings. Provider 429 and timeout outcomes set cooldowns; cooldowns and provider cooldown state can be persisted and restored in MongoDB. The implementation also supports Groq and OpenRouter-compatible commentary routing. No AI status or moderation call is allowed to expose credentials.

## 9. Prediction and Leaderboard Flow

Predictions use 0-based `over` values matching `Ball.over`; over `0` means the first over.

Submission validates innings, cycle, over range, bucket, match status, and over lock:
- the innings cannot be earlier than the active innings,
- the over cannot already be completed,
- any existing Ball for the match/cycle/innings/over locks the prediction.

The unique cycle-aware prediction index prevents duplicate submissions for the same user/match/cycle/innings/over.

At the 6th legal ball of an over, the server calculates total runs for that over, gets the bucket, and idempotently updates unscored prediction documents:
- exact bucket: 10 points,
- adjacent bucket: 3 points,
- non-adjacent bucket: 0 points.

The leaderboard aggregates predictions by user and ranks by total points descending, exact predictions descending, total predictions ascending, and username ascending.

## 10. Trade-offs and Design Decisions

### Implemented choices

- **MongoDB/Mongoose:** Provides a straightforward document model for evolving match state and durable jobs. Atomic counters and compound unique indexes provide sequence and duplicate protection.
- **Native `ws`:** Keeps REST and WebSocket traffic on one HTTP server and avoids another real-time dependency.
- **REST replay:** Reconnects can recover missed balls and page through MongoDB after transport loss.
- **MongoDB-backed AI state:** Quota cooldown and commentary queue state survive a backend restart.
- **Asynchronous AI:** Ball commentary is never allowed to block match persistence or live broadcasts.
- **Server-owned cricket state:** The frontend consumes server-computed snapshots instead of independently scoring deliveries.
- **Same-origin checks and role middleware:** Mutation routes are restricted by origin, authentication, and role where appropriate.

### Security considerations

JWT secrets and AI/provider/VAPID private keys are server-only. Password hashes use bcrypt and normal auth queries do not select `passwordHash`. Revoked tokens are SHA-256 digests rather than raw JWT values. CORS is restricted to `CLIENT_URL`.

### Known single-instance limitations

- The chat sliding-window limiter is in-memory.
- Match simulator loops and commentary worker queues are in-process.
- WebSocket subscribers and replay buffers exist in each Node process.

These features are not horizontally load-balanced. Shared Redis state/Pub/Sub would be a future improvement for chat limits and cross-instance WebSocket fan-out.

### AI and deployment constraints

AI latency and provider quotas can affect commentary, summaries, moderation, and Ask the Match. Provider failures are bounded by cooldown/retry logic, but production credentials and outage behavior remain externally dependent. Cross-site auth in production requires HTTPS, exact CORS origin configuration, and `Secure/SameSite=None` browser support.
