# Krikbuzz Live

Krikbuzz Live is a real-time cricket match centre built with **React + TypeScript + Vite** on the frontend and **Node.js + Express (CommonJS) + Mongoose + MongoDB** on the backend. Live deliveries, fan chat, AI ball-by-ball commentary, and leaderboard updates flow over standard **WebSockets (`ws`)** with race-safe missed-ball replay.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full system design, WebSocket protocol, sequence replay algorithm, AI grounding, and operational safeguards.

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite, React Router, native WebSocket API
- **Backend:** Node.js (v22+), Express 5 (CommonJS), `ws`, JWT + bcryptjs + HttpOnly cookies, Helmet, CORS
- **Database:** MongoDB Atlas / Mongoose 9
- **AI:** Google Gemini Developer API with five server-side credentials (default model `gemini-3.5-flash-lite`)

## Folder Structure

```text
krikbuzz-live/
├── client/src/
│   ├── auth/                  # AuthContext & hooks
│   ├── components/match/      # Scoreboard, Players, RecentBalls, BallCommentary,
│   │                          # AICommentary, AskMatch, FanChat, OverPredictionCard, LeaderboardCard
│   ├── hooks/                 # useMatchWebSocket
│   ├── lib/                   # api, matchesApi, communityApi, aiApi, matchWebSocketClient
│   ├── pages/                 # LoginPage, SignupPage, DashboardPage, MatchCentrePage
│   ├── styles/                # matchCentre.css
│   └── types/                 # match.ts
├── client/test/               # Native Node unit tests for WebSocket client
├── server/src/
│   ├── config/db.js
│   ├── controllers/           # matchController, communityController, aiController
│   ├── middleware/auth.js
│   ├── models/                # User, Match, Ball, SequenceCounter, ChatMessage, Prediction, Commentary
│   ├── routes/                # authRoutes, matchRoutes
│   ├── services/              # scoring, match, simulator, websocket, chat, chatRateLimiter,
│   │                          # moderation, prediction, geminiClient, commentary, askMatch
│   ├── app.js
│   └── server.js
└── server/test/               # auth, scoring, matches, websocket, community, lifecycle, aiFeatures, freshMatch
```

## Configuration (Environment Variable Names Only)

Create `server/.env` (ignored by Git; never commit actual values):

- `PORT` (defaults to `5000`)
- `CLIENT_URL` (defaults to `http://localhost:5173`)
- `MONGODB_URI`
- `JWT_SECRET` (private secret, at least 32 characters)
- `ADMIN_EMAIL` (private server-side email for initial admin provisioning)
- `ADMIN_PASSWORD` (private server-side password; 8–72 UTF-8 bytes)
- `ADMIN_NAME` (optional display name; defaults to `Krikbuzz Admin`)
- `COMMENTARY_GEMINI_API_KEY` and `COMMENTARY_GEMINI_FALLBACK_API_KEY`
- `ASK_MATCH_GEMINI_API_KEY`
- `MATCH_SUMMARY_GEMINI_API_KEY`
- `CHAT_MODERATION_GEMINI_API_KEY`
- `COMMENTARY_GEMINI_MODEL`, `COMMENTARY_GEMINI_FALLBACK_MODEL`, `ASK_MATCH_GEMINI_MODEL`, `MATCH_SUMMARY_GEMINI_MODEL`, `CHAT_MODERATION_GEMINI_MODEL` (optional; default `gemini-3.5-flash-lite`)
- `COMMENTARY_GEMINI_QUOTA_GROUP`, `COMMENTARY_GEMINI_FALLBACK_QUOTA_GROUP`, `ASK_MATCH_GEMINI_QUOTA_GROUP`, `MATCH_SUMMARY_GEMINI_QUOTA_GROUP`, `CHAT_MODERATION_GEMINI_QUOTA_GROUP`. Keys in the same Google Cloud project must share a group; use separate groups only for independently verified projects.
- `COMMENTARY_GEMINI_DAILY_REQUEST_BUDGET` (default `250`; bounds commentary API use and leaves headroom for other shared-project modules)
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (optional Web Push VAPID credentials; generate via `npx web-push generate-vapid-keys` inside `server/` — never put `VAPID_PRIVATE_KEY` in `client/`). If omitted, the backend still starts normally and reports notifications as unconfigured.
- `COMMENTARY_PROVIDER_ORDER` (defaults to `gemini,groq,openrouter`), `COMMENTARY_AI_ENABLED`, `GROQ_API_KEY` / `GROQ_MODEL`, and `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` (optional provider failover)

Optional frontend environment variables:

- `VITE_API_URL` (defaults to `http://localhost:5000/api` in local dev)
- `VITE_WS_URL` (optional explicit WebSocket URL; auto-upgrades to `wss://` on HTTPS)

## Run Locally

Backend:

```powershell
cd server
npm install
npm start
```

Frontend (second terminal):

```powershell
cd client
npm install
npm run dev
```

Open `http://localhost:5173`. Public signup always creates a `fan` account and ignores any requested role.

To provision the initial admin safely, set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and optionally `ADMIN_NAME` in the private `server/.env` file. Keep the password out of shell history, source control, frontend variables, and screenshots. Then run this from `server/`:

```powershell
npm run seed:admin
```

The backend startup also runs this bootstrap check. It creates an admin only when no admin exists and the configured email is unused. It never promotes an existing fan, changes an existing role, or creates a second admin. Repeated runs safely report that an admin already exists. Remove bootstrap variables after provisioning. There is no public admin-signup path; signup always creates a fan even if a client submits `role: "admin"`.

Sign in at `/login` using the provisioned account, then open **Admin dashboard** or navigate to `/admin`. The dashboard shows the admin identity and role, match count, AI and rule-based commentary totals, queue and missing-commentary counts, provider cooldowns, and backfill progress. It supports bounded backfill start, pause, and resume actions plus simulator status, start, stop, and one-ball step controls. Opening the dashboard does not start a backfill or simulator action.

Fans use `/dashboard` and can view matches, scores, commentary, chat, predictions, and Ask Match according to the existing app behavior. Fans do not see the admin link, and `/admin` shows access denied. Admin APIs enforce roles on the server.

Admin-only API endpoints:

- `GET /api/admin/ai/metrics`
- `POST /api/admin/ai/commentary/backfill` (`start`, `pause`, `resume`, or `retry-failed`)
- `POST /api/matches` (create a match)
- `POST /api/matches/:id/simulate` (`start`, `stop`, `step`, or `status`)
- `POST /api/matches/:id/summaries/generate`

If provisioning reports that the email already exists, check whether that account is a fan or an admin. The seed intentionally does not promote or replace either account. If there is already an admin, use that account. If the script reports missing variables, verify that `server/.env` has `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Never put credentials in `VITE_*` variables.

## Creating a Fresh Live T20 Match

Historical matches (including legacy `demo`) are preserved and never reset automatically. An authenticated **admin** can create a fresh match either via the **+ Create Fresh T20 Match** button on `/dashboard` or via:

```text
POST /api/matches
Content-Type: application/json

{
  "matchId": "demo-2026-12-24-002",
  "title": "India vs Australia",
  "venue": "Melbourne Cricket Ground",
  "maxOvers": 20,
  "startSimulator": true
}
```

Each new match starts at Innings `1`, Over `0.0`, score `0/0`, with its own isolated `SequenceCounter` (`ball_seq:<matchId>`). By default, `POST /api/matches` **automatically starts** the match simulator immediately after saving the match in MongoDB and verifies `simulator.running === true` before returning `201`. Duplicate match IDs return `409 Conflict`.

On backend restart, `matchLifecycleService.recoverLiveMatchSimulators()` automatically resumes simulators for all eligible live matches (`status: "live"` and `currentInnings <= maxInnings`) exactly once, while never restarting or modifying completed/legacy matches such as `demo`.

## API Endpoints

- `GET /api/health`
- `POST /api/auth/signup`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`
- `GET /api/matches`
- `POST /api/matches` *(admin)* — create fresh T20 match
- `GET /api/matches/:id`
- `GET /api/matches/:id/balls?since=0&limit=50`
- `POST /api/matches/:id/simulate` *(admin)* — `start` | `stop` | `step` | `status`
- `GET /api/matches/:id/chat?limit=50`
- `POST /api/matches/:id/chat` *(fan, 5 msgs / 10s rate limit, AI moderation)*
- `POST /api/matches/:id/predictions` *(fan, 0-based `over`, locked when over starts)*
- `GET /api/matches/:id/predictions/me` *(authenticated)*
- `GET /api/matches/:id/leaderboard?limit=50`
- `GET /api/matches/:id/commentary?sinceSeq=0&limit=50&order=desc`
- `GET /api/admin/ai/metrics` *(admin; durable queue, AI-source, cooldown, and backfill metrics)*
- `POST /api/admin/ai/commentary/backfill` *(admin; `start`, `pause`, `resume`, or `retry-failed`)*
- `POST /api/matches/:id/ask` *(authenticated, grounded in MongoDB stats)*

### Authentication and session handling

`POST /api/auth/signup` and `POST /api/auth/login` return a safe `{ token, user }` response and set the same JWT in an `HttpOnly`, `SameSite=Lax` cookie. Tokens use HS256, the server-side `JWT_SECRET`, and a seven-day expiry. Protected endpoints accept either the cookie or `Authorization: Bearer <token>`. The server loads the current user and role from MongoDB on each authenticated request, so deleting a user or changing their role takes effect without waiting for token expiry. Public signup always creates a `fan`.

The browser frontend uses the cookie (`credentials: include`), keeps the user profile in React memory, and restores the session through `GET /api/auth/me`; it does not persist the JWT in local storage. The JSON token is returned for API clients as required by the API contract, so clients that retain it must treat it as a bearer secret and avoid exposing it to scripts or storing it in browser local storage.

`POST /api/auth/logout` revokes each valid token presented by cookie or Bearer header before returning success and clears the cookie. MongoDB stores only a SHA-256 token digest with the token expiry; protected requests reject the digest immediately, and a TTL index later removes expired revocations. Login and signup are rate-limited. Passwords use bcrypt; public signup cannot assign roles.

Commentary jobs are stored in MongoDB in the `commentaries` collection. Unique match/cycle/innings/sequence keys make enqueue idempotent, and workers atomically claim pending jobs with expiring processing leases. Startup recovers expired leases and resumes eligible jobs; provider cooldowns and retry times are persisted. Primary Gemini, fallback-provider AI, and rule-based text use distinct `source` values. Historical scans do not start automatically.

An admin can start a bounded historical scan with:

```json
{ "action": "start", "matchId": "demo", "maxBalls": 25, "batchSize": 10 }
```

Send the JSON body to `/api/admin/ai/commentary/backfill` with the authenticated admin session and the configured same-origin `Origin` header. Each scan/resume is capped at 1,000 balls and the batch cap is 50. Use `pause` to stop scanning, `resume` with a new `maxBalls` budget to continue from its saved cursor, and `retry-failed` to requeue failed or retry-exhausted jobs after fixing provider availability. Backfill jobs are lower priority than live commentary.

**WebSocket (`ws`)**
- `ws://localhost:5000/ws?matchId=<id>&since=<lastSeq>` (`wss://` automatically on HTTPS)

## Tests & Build Checks

```powershell
cd server
npm test
```

Run backend integration tests only against a disposable MongoDB database; they create and remove their uniquely identified test fixtures. Focused auth/RBAC tests can be run from `server/` with:

```powershell
node --test test/auth.test.js test/adminBootstrap.test.js
```

```powershell
cd client
npm run build
npm run lint
node --test test/matchWebSocketClient.test.ts
```

## PWA, Push Notifications & Voice Ask Match

### Progressive Web App (PWA)
- **Install:** Open the site in Chrome/Edge (or Safari on iOS) and click **Install App** when the install banner appears, or use the browser menu (**Install app** / **Share → Add to Home Screen**).
- **Offline behaviour:** [sw.js](./client/public/sw.js) caches the app shell and static assets (`Cache First`), uses `Network First` with cached fallback for public match data, and keeps authentication, admin, predictions, chat, and notifications `Network Only`. When offline, an offline banner is shown and cached scorecards are explicitly labelled with their last-updated timestamp.
- **Updates:** When a new service worker is ready, an **Update App** banner appears so you can reload safely without interrupting active match viewing unnecessarily.

### Push Notifications (Web Push + VAPID)
- Generate VAPID keys locally:
  ```powershell
  cd server
  npx web-push generate-vapid-keys
  ```
- Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (e.g. `mailto:you@example.com`) in `server/.env`.
- Browser notification permission is **only** requested when an authenticated user clicks **Enable Match Alerts** in the Match Centre. Events cover wickets, match start, innings completion, and match completion, deduplicated per event in MongoDB.
- **Troubleshooting:** If permission is blocked, reset site notifications in browser settings. Real background push delivery requires HTTPS (or `localhost`) and valid VAPID keys.

### Voice Ask Match
- Click **Mic** inside **Ask the Match** to dictate a cricket question via the browser's `SpeechRecognition` / `webkitSpeechRecognition` API.
- Recognized text populates the input box so you can review or edit it before clicking **Ask** (raw audio is never recorded or sent to AI providers).
- Use **Speak answer** / **Stop speaking** or the **Speak new answers** opt-in toggle for browser `SpeechSynthesis` playback.
- **Browser compatibility:** Speech recognition requires Chromium/Chrome/Edge or Safari with microphone permission; Firefox and unsupported browsers fall back cleanly to text input.

## Production Deployment & Health Checks

Reference templates are provided in [server/.env.example](./server/.env.example), [client/.env.example](./client/.env.example), and [client/vercel.json](./client/vercel.json).

1. **Backend (`server/`):**
   - Set `NODE_ENV=production`, `PORT`, `CLIENT_URL` (exact frontend origin), `MONGODB_URI`, `JWT_SECRET` (32+ chars), and your server-side AI keys.
   - Start command: `npm start` (`node src/server.js`).
   - Verify health: `GET https://<backend-host>/api/health` -> `200 {"status":"ok"}`.
   - WebSocket endpoint: `wss://<backend-host>/ws?matchId=demo&since=0` (`ws` attaches to the same HTTP/HTTPS server).
2. **Frontend (`client/`):**
   - Set `VITE_API_URL=https://<backend-host>/api` (and optionally `VITE_WS_URL=wss://<backend-host>/ws`; `buildWebSocketUrl` automatically upgrades `ws://` to `wss://` on HTTPS).
   - Build command: `npm run build` (outputs `client/dist/`).

## Known Limitations

- Single-node in-memory chat rate limiter (multi-instance deployments should use shared storage for chat limits); commentary jobs and provider cooldowns are MongoDB-backed and safe for multiple workers.
- Legacy completed matches are intentionally preserved; run fresh live tests on a newly created match ID.
- Frontend tests currently cover the WebSocket controller logic; DOM component testing libraries (e.g., React Testing Library) are not installed.
- Not yet deployed publicly; configure `CLIENT_URL`, `VITE_API_URL`, TLS (`wss://`), and secrets in your hosting platform before production deployment.

## OSLP M1–M7 Compliance Snapshot

This is an evidence snapshot, not a claim of full compliance. M1–M5 were not reassessed during this QA closure, and their prior evidence is not available here.

| Milestone | Status | Evidence and remaining gaps |
| --- | --- | --- |
| M1 | NOT REASSESSED | No new verification evidence captured in this closure. |
| M2 | NOT REASSESSED | No new verification evidence captured in this closure. |
| M3 | NOT REASSESSED | No new verification evidence captured in this closure. |
| M4 | NOT REASSESSED | No new verification evidence captured in this closure. |
| M5 | NOT REASSESSED | No new verification evidence captured in this closure. |
| M6 | PARTIAL | The live Match Centre displayed balls with “AI commentary was not completed” as well as distinct rule-based text. The previously reported database audit found 11,001 balls and 2,996 missing commentary records; these counts were not refreshed in this closure. |
| M7 | PARTIAL | Keyboard, responsive, labels, and signup error-announcement checks passed on the tested pages. Actual screen-reader speech, authorized admin access, service-worker activation/offline control, and WebSocket reconnection remain unverified. No application modal was present to test focus trapping. |
