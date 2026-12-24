# Krikbuzz Live

Krikbuzz Live is a real-time cricket match centre built with **React + TypeScript + Vite** on the frontend and **Node.js + Express (CommonJS) + Mongoose + MongoDB Atlas** on the backend. Live ball-by-ball updates are delivered over standard **WebSockets (`ws`)** with race-safe missed-ball replay.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full WebSocket protocol, sequence replay algorithm, race-condition guarantees, and heartbeat/backpressure design.

## Requirements

- Node.js (v22+) and npm
- A MongoDB Atlas connection string

## Configuration

Create `server/.env` with the backend settings:

- `PORT` (defaults to `5000`)
- `CLIENT_URL` (defaults to `http://localhost:5173`)
- `MONGODB_URI`
- `JWT_SECRET` (strong private secret, at least 32 characters)
- `GEMINI_API_KEY` (used server-side for AI chat moderation)
- `GEMINI_MODEL` (optional, defaults to `gemini-3.5-flash-lite`)

Keep actual credentials in `.env`; environment files are ignored by Git.

Optional frontend environment variables:

- `VITE_API_URL` (defaults to `http://localhost:5000/api` in local dev)
- `VITE_WS_URL` (optional explicit WebSocket URL; automatically uses `wss://` when served over HTTPS)

## Run Locally

Backend:

```powershell
cd server
npm install
npm start
```

Frontend (separate terminal):

```powershell
cd client
npm install
npm run dev
```

Open the Vite URL (normally `http://localhost:5173`). Sign up or log in, then visit `/matches/demo` (or click **Open Live Match Centre →** on the dashboard).

## REST & WebSocket Endpoints

**Auth**
- `POST /api/auth/signup`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`
- `GET /api/health`

**Matches**
- `GET /api/matches`
- `GET /api/matches/:id`
- `GET /api/matches/:id/balls?since=0&limit=50`
- `POST /api/matches/:id/simulate` (JWT + admin role required)

**Fan Chat, Predictions & Leaderboard**
- `GET /api/matches/:id/chat?limit=50`
- `POST /api/matches/:id/chat` (JWT + fan role, 5 messages / 10s rate limit, AI moderation)
- `POST /api/matches/:id/predictions` (JWT + fan role, 0-based `over`, locked once over starts)
- `GET /api/matches/:id/predictions/me` (JWT required)
- `GET /api/matches/:id/leaderboard?limit=50`

**WebSocket (`ws`)**
- `ws://localhost:5000/ws?matchId=demo&since=0`
- Automatically uses `wss://` in HTTPS production deployments.

### Quick Browser WebSocket Example

```js
const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
const socket = new WebSocket(`${protocol}//localhost:5000/ws?matchId=demo&since=0`)

socket.addEventListener('message', (event) => {
  const ball = JSON.parse(event.data)
  console.log(`#${ball.seq} ${ball.over}.${ball.ball}: ${ball.summary}`)
})
```

## Checks & Tests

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
