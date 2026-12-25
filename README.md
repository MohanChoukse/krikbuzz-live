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
- `COMMENTARY_GEMINI_API_KEY` and `COMMENTARY_GEMINI_FALLBACK_API_KEY`
- `ASK_MATCH_GEMINI_API_KEY`
- `MATCH_SUMMARY_GEMINI_API_KEY`
- `CHAT_MODERATION_GEMINI_API_KEY`
- `COMMENTARY_GEMINI_MODEL`, `COMMENTARY_GEMINI_FALLBACK_MODEL`, `ASK_MATCH_GEMINI_MODEL`, `MATCH_SUMMARY_GEMINI_MODEL`, `CHAT_MODERATION_GEMINI_MODEL` (optional; default `gemini-3.5-flash-lite`)
- `COMMENTARY_GEMINI_QUOTA_GROUP`, `COMMENTARY_GEMINI_FALLBACK_QUOTA_GROUP`, `ASK_MATCH_GEMINI_QUOTA_GROUP`, `MATCH_SUMMARY_GEMINI_QUOTA_GROUP`, `CHAT_MODERATION_GEMINI_QUOTA_GROUP`. Keys in the same Google Cloud project must share a group; use separate groups only for independently verified projects.
- `COMMENTARY_GEMINI_DAILY_REQUEST_BUDGET` (default `250`; bounds commentary API use and leaves headroom for other shared-project modules)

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

Open `http://localhost:5173`. Public signup always creates a `fan` account. To promote a user to `admin` for match creation and simulator controls, update that user's `role` field to `"admin"` directly in MongoDB.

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
- `POST /api/matches/:id/ask` *(authenticated, grounded in MongoDB stats)*

**WebSocket (`ws`)**
- `ws://localhost:5000/ws?matchId=<id>&since=<lastSeq>` (`wss://` automatically on HTTPS)

## Tests & Build Checks

```powershell
cd server
npm test
```

```powershell
cd client
npm run build
npm run lint
node --test test/matchWebSocketClient.test.ts
```

## Known Limitations

- Single-node in-memory chat rate limiter and commentary queue (multi-instance deployments should use Redis for shared state).
- Legacy completed matches are intentionally preserved; run fresh live tests on a newly created match ID.
- Frontend tests currently cover the WebSocket controller logic; DOM component testing libraries (e.g., React Testing Library) are not installed.
- Not yet deployed publicly; configure `CLIENT_URL`, `VITE_API_URL`, TLS (`wss://`), and secrets in your hosting platform before production deployment.
