# Krikbuzz Live

Krikbuzz Live is a React, TypeScript, and Vite frontend backed by an Express,
Mongoose, and MongoDB Atlas API. The current backend includes account signup,
login, session validation, and logout.

## Requirements

- Node.js and npm
- A MongoDB Atlas connection string

## Configuration

Create `server/.env` with the backend settings:

- `PORT`
- `CLIENT_URL`
- `MONGODB_URI`
- `JWT_SECRET`

Keep actual credentials in `.env`; environment files are ignored by Git.
Use a strong, private value for `JWT_SECRET`.

The client uses `http://localhost:5000/api` by default. To use a different API
base URL, set the optional `VITE_API_URL` in the client environment.

## Run locally

In one terminal:

```powershell
cd server
npm install
npm start
```

In another terminal:

```powershell
cd client
npm install
npm run dev
```

Open the Vite URL printed in the client terminal (normally
`http://localhost:5173`).

## Authentication API

- `POST /api/auth/signup`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`
- `GET /api/health`

The JWT is kept in an HttpOnly cookie. The client sends it automatically with
credentialed API requests.

## Checks

```powershell
cd server
npm test
```

```powershell
cd client
npm run build
npm run lint
```
