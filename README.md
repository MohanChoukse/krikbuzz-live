# Krikbuzz Live

## 1. Project Overview

**Krikbuzz Live** is a real-time cricket match centre for following simulated T20 matches. It combines match state and ball-by-ball delivery, community features, predictions, AI-generated ball commentary, and an Ask the Match assistant.

The application addresses the need for a continuously updated, browser-accessible cricket viewing experience when a backend match simulator is active. Target users are cricket fans who want live scores and commentary, fans who want to chat and predict over results, and authorized admins who create and control matches.

Main implemented areas include:
- Fan and admin authentication.
- Match listing and match-centre views.
- Persisted, sequence-numbered ball-by-ball updates.
- Native WebSocket live delivery with replay and reconnection.
- Fan chat and prediction/leaderboard features.
- Gemini-based, fallback-provider, and rule-based ball commentary.
- Grounded Ask the Match answers.
- Match creation, simulation controls, summaries, and AI backfill controls for admins.
- Web Push, PWA support, and voice Ask Match in the frontend.

## 2. Tech Stack

| Area | Technologies actually used |
| --- | --- |
| Frontend | React 19, TypeScript, Vite 8, React Router 7 |
| Backend | Node.js, Express 5, CommonJS |
| Database | MongoDB, Mongoose 9 |
| Authentication | JSON Web Tokens (HS256), bcryptjs, HttpOnly cookies |
| Real-time communication | Native WebSocket API, `ws` server |
| AI integration | Google Gemini Developer API; Groq and OpenRouter-compatible commentary providers |
| Security/middleware | Helmet, CORS, `express-rate-limit`, same-origin checks |
| Push notifications | Web Push with VAPID |
| Testing | Node.js native test runner (`node --test`) |
| Frontend tooling | ESLint, TypeScript project build, Vite build |
| Deployment/configuration | Vercel SPA rewrite configuration for the frontend; no backend deployment configuration is included |

## 3. Features and Implementation Status

| Feature | Description | Status |
| --- | --- | --- |
| Authentication and authorization | Signup/login/logout, JWT cookies and Bearer tokens, server reloaded users, fan/admin role checks | Implemented |
| Fan/Admin roles | Public signup creates only `fan`; initial admin bootstrap and admin-only routes are implemented | Implemented |
| Live match feed | Match list/detail pages and server-computed match snapshots | Implemented |
| Ball-by-ball commentary | Ball data is persisted and AI/rule commentary is stored and exposed | Implemented |
| WebSocket updates | Shared HTTP server exposes `/ws`; live, replay, and auxiliary events are implemented | Implemented |
| Reconnection and replay | Exponential reconnect, sequence deduplication, gap recovery, REST replay, race-safe server replay | Implemented |
| Predictions | Fan submission, locking, 0-based over indexes, cycle-aware scoring | Implemented |
| Leaderboard | Persisted prediction aggregation and ranking | Implemented |
| Fan chat | 1-500 character chat with moderation and fan role enforcement | Implemented |
| Rate limiting | Login/signup rate limiter and in-memory per-user chat limiter | Implemented |
| AI moderation | Gemini-based moderation with deterministic rules and fail-closed provider behavior | Implemented |
| AI commentary | Async MongoDB queue, Gemini primary/fallback, Groq/OpenRouter provider routing, rule fallback | Implemented |
| Ask the Match | Grounded MongoDB statistics and Gemini answer generation | Implemented |
| Admin controls | Match creation/simulation, AI metrics/backfill, summaries | Implemented |
| Responsive UI | Responsive CSS and PWA/voice components are present; visual behavior is Not Verified in a judge browser | Partially Implemented |

No demo credentials are created or promoted by this documentation.

## 4. Project Architecture

The React frontend communicates with an Express REST API and the shared `/ws` WebSocket endpoint. MongoDB stores users, matches, balls, commentary, predictions, chat, state, notification preferences, and AI operational state.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the data model, sequence/replay design, live match flow, AI architecture, and trade-offs.

## 5. Installation and Local Setup

Run from the repository root on Windows PowerShell.

### Clone

```powershell
git clone https://github.com/MohanChoukse/krikbuzz-live.git
cd krikbuzz-live
```

### Frontend dependencies

```powershell
cd client
npm install
```

### Backend dependencies

```powershell
cd ..\server
npm install
```

### Configure environment variables

Copy the supplied examples rather than copying real secrets:

```powershell
Copy-Item server\.env.example server\.env
Copy-Item client\.env.example client\.env
```

Edit `server/.env` and `client/.env` with your own local values.

### Start backend

In the `server/` directory:

```powershell
npm start
```

The backend requires `MONGODB_URI` and `JWT_SECRET`.

### Start frontend

In a second terminal, from `client/`:

```powershell
npm run dev
```

The Vite default local URL is `http://localhost:5173`.

### Test commands

Backend:

```powershell
cd server
npm test
```

Frontend:

```powershell
cd client
npm test
```

### Frontend production build

```powershell
cd client
npm run build
```

The built static output is written to `client/dist/`.

## 6. Environment Variables

Use [server/.env.example](./server/.env.example) for backend variables and [client/.env.example](./client/.env.example) for frontend variables.

Backend variables are private and must not be prefixed with `VITE_` or sent to the browser. Required core values are `MONGODB_URI` and `JWT_SECRET`; `CLIENT_URL` should identify the exact allowed frontend origin. `PORT` and `NODE_ENV` are optional defaults/configuration.

Frontend variables are exposed to browser code:
- `VITE_API_URL` is the REST API base URL, defaulting to `http://localhost:5000/api`.
- `VITE_WS_URL` is an optional explicit WebSocket base URL. Without it, the frontend derives the WebSocket URL from `VITE_API_URL` or the browser location.

AI keys and VAPID private keys are server-only. The repository `.gitignore` excludes `.env` and `.env.*` except for `.env.example` files.

## 7. API Documentation

REST routes are mounted under `/api`. Authentication accepts an HttpOnly `krikbuzz_session` cookie or `Authorization: Bearer <token>`.

### `GET /api/health`
- **Authentication:** None
- **Purpose:** Basic process health check.
- **Parameters:** None
- **Response:** `{ "status": "ok" }`

### `POST /api/auth/signup`
- **Authentication:** None, but same-origin is checked when `Origin` is present.
- **Purpose:** Create a fan account.
- **Body:** `{ "name": string (1-100 chars), "email": string, "password": string (8-72 UTF-8 bytes) }`
- **Success:** `201` with `{ "success": true, "message": string, "token": string, "user": { "id", "name", "email", "role" } }`
- **Cookie:** Sets `krikbuzz_session`.
- **Note:** Public signup ignores requested roles and creates `role: "fan"`.

### `POST /api/auth/login`
- **Authentication:** None, but same-origin is checked when `Origin` is present.
- **Purpose:** Authenticate an existing account.
- **Body:** `{ "email": string, "password": string }`
- **Success:** `{ "success": true, "message": string, "token": string, "user": { "id", "name", "email", "role" } }`
- **Cookie:** Sets `krikbuzz_session`.

### `GET /api/auth/me`
- **Authentication:** Required
- **Purpose:** Re-load the current user and role from MongoDB.
- **Response:** `{ "success": true, "user": { "id", "name", "email", "role" } }`

### `POST /api/auth/logout`
- **Authentication:** Optional; revokes presented valid cookie/Bearer token.
- **Purpose:** Revoke the presented token and clear the auth cookie.
- **Body:** None
- **Response:** `{ "success": true, "message": "Logged out successfully." }`

### `GET /api/matches`
- **Authentication:** None
- **Purpose:** List matches with server-computed scores.
- **Response:** `{ "success": true, "count": number, "matches": Match[] }`

### `GET /api/matches/:id`
- **Authentication:** None
- **Purpose:** Get one match and simulator status.
- **Parameters:** `id` pattern `[A-Za-z0-9_-]{1,64}`
- **Response:** `{ "success": true, "match": Match, "simulator": object }`

### `GET /api/matches/:id/balls?since=0`
- **Authentication:** None
- **Purpose:** Fetch persisted balls after a sequence number.
- **Query:** `since` non-negative integer, default `0`; `limit` integer `1-200`, default `50`
- **Response:** `{ "success": true, "matchId": string, "since": number, "limit": number, "count": number, "hasMore": boolean, "balls": Ball[] }`

### `POST /api/matches/:id/predictions`
- **Authentication:** Required fan
- **Purpose:** Submit a next-over prediction.
- **Body:** `{ "innings": positive integer, "over": 0-based non-negative integer, "bucket": "0-5" | "6-10" | "11+", "cycleNumber"?: positive integer }`
- **Success:** `201` `{ "success": true, "prediction": Prediction }`

### `GET /api/matches/:id/leaderboard`
- **Authentication:** None
- **Purpose:** List ranked predictions for a match/cycle.
- **Query:** `limit` `1-100`, default `50`; `cycleNumber` optional positive integer
- **Response:** `{ "success": true, "matchId": string, "cycleNumber": number|null, "count": number, "leaderboard": object[] }`

### `POST /api/matches/:id/chat`
- **Authentication:** Required fan
- **Purpose:** Validate, moderate, persist, and broadcast a fan chat message.
- **Body:** `{ "message": string (1-500 chars) }`
- **Success:** `201` `{ "success": true, "message": ChatMessage }`
- **Rate limit:** 5 messages per 10 seconds per user in process memory.

### `GET /api/matches/:id/chat`
- **Authentication:** None
- **Purpose:** Read recent chat messages.
- **Query:** `limit` `1-100`, default `50`; optional `before`
- **Response:** `{ "success": true, "matchId": string, "count": number, "messages": ChatMessage[] }`

### `POST /api/matches/:id/ask`
- **Authentication:** Required
- **Purpose:** Answer a match question using grounded match statistics and optional Gemini generation.
- **Body:** `{ "question": string (1-300 chars) }`
- **Response:** `{ "success": true, "answer": string, "matchId": string, "contextAvailable": boolean }`

### `POST /api/matches/:id/simulate`
- **Authentication:** Required admin
- **Purpose:** Start, stop, step, or query a match simulator.
- **Body:** `{ "action": "start" | "stop" | "step" | "status" }`; omitted action defaults to `"step"`
- **Response:** `{ "success": true, "action": string, "simulator": object, "match": Match, ... }`

### Additional implemented routes

- `POST /api/matches` — authenticated admin; body supports `matchId`, `title`, `venue`, `format`, `maxOvers`, `startSimulator`.
- `GET /api/matches/:id/commentary?sinceSeq=0&limit=50&order=desc`
- `GET /api/matches/:id/predictions/me?cycleNumber=<positive>`
- `GET /api/matches/:id/summaries?cycleNumber=<positive>`
- `POST /api/matches/:id/summaries/generate` — authenticated admin
- `GET /api/ai/status?module=commentary|ask_match|chat_moderation|match_summary`
- `GET /api/admin/ai/metrics` — authenticated admin
- `POST /api/admin/ai/commentary/backfill` — authenticated admin
- `GET /api/notifications/status`
- `POST /api/notifications/subscribe`
- `POST /api/notifications/unsubscribe`

## 8. WebSocket Documentation

- **Path:** `/ws`
- **Development URL:** `ws://localhost:5000/ws?matchId=<id>&since=<lastSeq>`
- **Production URL:** `wss://<backend-host>/ws?matchId=<id>&since=<lastSeq>`
- **Connection parameters:** `matchId` is required and must match `[A-Za-z0-9_-]{1,64}`. `since` is an optional non-negative safe integer and defaults to `0`.

The server sends JSON events:
- `ball`: live or replayed sequence-numbered ball payload, plus `matchSnapshot` for live events.
- `chat_message`: `{ type, matchId, message }`.
- `leaderboard_updated`: match/cycle/innings/over result and scoring counts.
- `commentary`: commentary text/status for a ball sequence.
- `cycle_started`: continuous-cycle transition information.

The `ball` event uses the `seq` field as a match-local monotonic sequence number. Replay and live delivery use the same `Ball` payload shape. No WebSocket authentication is implemented; access is controlled by match ID, while mutation REST endpoints use JWT role middleware.

The browser reconnects after 1, 2, 4, 8, 16, then 30 seconds, reconnecting with the latest processed sequence. It ignores sequences it already processed, buffers gaps, and recovers missing balls with paginated `GET /api/matches/:id/balls?since=<seq>`.

The server subscribes before querying MongoDB for replay, buffers concurrent events, then atomically sends buffered events after the replay high-water mark to prevent race-condition loss or duplicates. Replay pages contain at most 200 balls; slow clients are disconnected with close code `1013`.

## 9. Test Logins

**Demo credentials: To be configured and verified before submission.**

Public signup at `/signup` is supported and always creates a fan account. An admin must be provisioned privately with `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and optional `ADMIN_NAME`, then `npm run seed:admin` from `server/`. The bootstrap and seed never promote an existing fan or create a second admin.

Do not use or publish any password in this repository or in README examples.

## 10. Testing and Verification

Executed commands and outcomes:

| Command | Result |
| --- | --- |
| `cd server && npm test` | Passed: 139 tests, 0 failures |
| `cd client && npm test` | Passed: 19 tests, 0 failures |
| `cd client && npm run build` | Passed; Vite built `client/dist/` |
| `cd client && npm run lint` | Passed |

Backend tests cover auth/RBAC, lifecycle, match APIs, scoring, WebSocket behavior, chat/community, AI queue/provider behavior, and notifications. Frontend tests cover route access, API errors, WebSocket client/replay behavior, PWA/voice behavior, and session handling.

Manual verification still required for public hosting, HTTPS cross-site cookies, actual provider credentials, real push delivery, browser speech APIs, and responsive visual behavior.

## 11. Deployment

The frontend contains `client/vercel.json`, which rewrites SPA routes to `index.html`. A production frontend host can be deployed from `client/` with `npm run build`.

Set `VITE_API_URL=https://<backend-host>/api` and optionally `VITE_WS_URL=wss://<backend-host>/ws`.

Backend hosting, database hosting, and the public backend URL are **Not Verified** in this repository audit. The backend must run `npm start`, have MongoDB network access, and expose both `/api/*` and `/ws`.

Required backend production configuration includes `NODE_ENV=production`, `PORT`, `CLIENT_URL`, `MONGODB_URI`, `JWT_SECRET`, and any enabled AI/VAPID variables. `CLIENT_URL` must exactly match the frontend origin because CORS and same-origin checks use it.

The cookie mode is `Secure` and `SameSite=None` in production; the frontend and backend must use HTTPS and compatible cross-site browser policy.

## 12. AI Usage Log

### AI in the application
- **Google Gemini:** Implemented for Ask the Match, chat moderation, match summaries, and primary/fallback ball commentary.
- **Groq and OpenRouter-compatible providers:** Implemented as commentary provider failover alternatives.
- **Rule-based commentary/moderation:** Implemented as fallback/deterministic behavior.
- Gemini requests use server-side keys, timeout/retry/cooldown handling, quota groups, and structured grounded context.

### AI during development
No verified project record identifies the AI tools, prompts, or review process used to generate repository code. This should not be inferred from the presence of AI features in the application.

## 13. Known Limitations

- The chat rate limiter is in-memory and is not shared across multiple backend instances.
- Only one backend process owns the in-process commentary/simulator state; horizontal scaling needs shared scheduling/Pub/Sub design.
- Live match delivery currently uses one Node HTTP/WebSocket server; Redis Pub/Sub is not implemented for cross-instance broadcasts.
- AI availability and quotas depend on configured providers and credentials.
- Chat moderation missing-provider behavior fails closed with `503`; it does not send unmoderated chat.
- Existing project documentation does not provide verified demo credentials.
- Public deployment, production CORS/cookies, VAPID delivery, and judge-browser PWA behavior remain unverified.
