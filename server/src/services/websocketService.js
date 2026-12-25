const { WebSocket, WebSocketServer } = require("ws");
const Ball = require("../models/Ball");
const Match = require("../models/Match");
const { describeBallOutcome } = require("./scoringService");

const WS_PATH = "/ws";
const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30000;
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024;
const DEFAULT_MAX_BUFFERED_AMOUNT_BYTES = 1024 * 1024;
const DEFAULT_MAX_REPLAY_BUFFER_SIZE = 500;
const DEFAULT_REPLAY_PAGE_SIZE = 200;

const CLOSE_CODE_NORMAL = 1000;
const CLOSE_CODE_GOING_AWAY = 1001;
const CLOSE_CODE_POLICY_VIOLATION = 1008;
const CLOSE_CODE_INTERNAL_ERROR = 1011;
const CLOSE_CODE_TRY_AGAIN_LATER = 1013;
const CLOSE_CODE_MATCH_NOT_FOUND = 4404;

function isValidMatchId(matchId) {
  return typeof matchId === "string" && MATCH_ID_PATTERN.test(matchId);
}

function parseSinceParam(rawSince) {
  if (rawSince === null || rawSince === undefined || rawSince === "") {
    return { valid: true, value: 0 };
  }
  if (typeof rawSince !== "string" || !/^\d+$/.test(rawSince)) {
    return { valid: false, value: null };
  }
  const parsed = Number(rawSince);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { valid: false, value: null };
  }
  return { valid: true, value: parsed };
}

function toIsoTimestamp(value) {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

function formatMatchSnapshot(match) {
  if (!match || typeof match !== "object") {
    return undefined;
  }

  return {
    matchId: match.matchId,
    status: match.status,
    continuousCycles: Boolean(match.continuousCycles),
    cycleNumber: match.cycleNumber ?? 1,
    lastCompletedCycleResult: match.lastCompletedCycleResult ?? null,
    maxInnings: match.maxInnings ?? 2,
    maxOvers: match.maxOvers ?? 20,
    currentInnings: match.currentInnings,
    firstInningsScore: match.firstInningsScore ?? null,
    target: match.target ?? null,
    result: match.result ?? null,
    score: match.score,
    batRuns: match.batRuns,
    wickets: match.wickets,
    legalBalls: match.legalBalls,
    totalDeliveries: match.totalDeliveries,
    currentOver: match.currentOver,
    currentRunRate: match.currentRunRate,
    extras: match.extras,
    battingTeam: match.battingTeam,
    bowlingTeam: match.bowlingTeam,
    currentBatsman: match.currentBatsman,
    nonStriker: match.nonStriker,
    currentBowler: match.currentBowler,
    lastSeq: match.lastSeq,
    updatedAt: toIsoTimestamp(match.updatedAt),
  };
}

/**
 * Formats a persisted Ball record (or Ball DTO) into the canonical WebSocket event.
 */
function formatBallEvent(ball, matchSnapshot = undefined) {
  const event = {
    type: "ball",
    seq: ball.seq,
    matchId: ball.matchId,
    cycleNumber: ball.cycleNumber ?? 1,
    innings: ball.innings,
    over: ball.over,
    ball: ball.ball,
    batter: ball.batter,
    bowler: ball.bowler,
    runs: ball.runs,
    extras: ball.extras,
    extraType: ball.extraType,
    wicket: Boolean(ball.wicket),
    wicketType: ball.wicketType ?? null,
    legalDelivery: Boolean(ball.legalDelivery),
    totalRuns: ball.totalRuns,
    summary: ball.summary || describeBallOutcome(ball),
    timestamp: toIsoTimestamp(ball.timestamp),
  };

  if (matchSnapshot) {
    event.matchSnapshot = formatMatchSnapshot(matchSnapshot);
  }

  return event;
}

async function defaultMatchExists(matchId) {
  const existing = await Match.exists({ matchId });
  return Boolean(existing);
}

async function defaultGetHighWaterMark(matchId) {
  const latest = await Ball.findOne({ matchId })
    .sort({ seq: -1 })
    .select("seq")
    .lean();
  return latest ? latest.seq : 0;
}

async function defaultFetchMissedBalls({ matchId, afterSeq, upToSeq, limit }) {
  return Ball.find({
    matchId,
    seq: { $gt: afterSeq, $lte: upToSeq },
  })
    .sort({ seq: 1 })
    .limit(limit)
    .lean();
}

class MatchWebSocketService {
  constructor(options = {}) {
    this.wss = null;
    this.heartbeatTimer = null;
    this.subscribers = new Map(); // matchId -> Set<clientState>
    this.logger = options.logger || console;

    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.maxPayloadBytes =
      options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.maxBufferedAmountBytes =
      options.maxBufferedAmountBytes ?? DEFAULT_MAX_BUFFERED_AMOUNT_BYTES;
    this.maxReplayBufferSize =
      options.maxReplayBufferSize ?? DEFAULT_MAX_REPLAY_BUFFER_SIZE;
    this.replayPageSize = options.replayPageSize ?? DEFAULT_REPLAY_PAGE_SIZE;

    // Injectable data providers (default to MongoDB models; injectable for race tests).
    this.matchExists = options.matchExists || defaultMatchExists;
    this.getHighWaterMark =
      options.getHighWaterMark || defaultGetHighWaterMark;
    this.fetchMissedBalls =
      options.fetchMissedBalls || defaultFetchMissedBalls;
  }

  attach(httpServer, options = {}) {
    if (this.wss) {
      return this.wss;
    }

    if (options.heartbeatIntervalMs !== undefined) {
      this.heartbeatIntervalMs = options.heartbeatIntervalMs;
    }
    if (options.maxPayloadBytes !== undefined) {
      this.maxPayloadBytes = options.maxPayloadBytes;
    }
    if (options.maxBufferedAmountBytes !== undefined) {
      this.maxBufferedAmountBytes = options.maxBufferedAmountBytes;
    }
    if (options.maxReplayBufferSize !== undefined) {
      this.maxReplayBufferSize = options.maxReplayBufferSize;
    }
    if (options.replayPageSize !== undefined) {
      this.replayPageSize = options.replayPageSize;
    }
    if (options.logger !== undefined) {
      this.logger = options.logger;
    }
    if (options.matchExists !== undefined) {
      this.matchExists = options.matchExists;
    }
    if (options.getHighWaterMark !== undefined) {
      this.getHighWaterMark = options.getHighWaterMark;
    }
    if (options.fetchMissedBalls !== undefined) {
      this.fetchMissedBalls = options.fetchMissedBalls;
    }

    this.wss = new WebSocketServer({
      server: httpServer,
      path: WS_PATH,
      maxPayload: this.maxPayloadBytes,
    });

    this.wss.on("connection", (ws, req) => {
      void this.handleConnection(ws, req);
    });

    this.wss.on("error", (error) => {
      this.logger.error(`[WebSocket] Server error: ${error?.name || "Error"}`);
    });

    this.startHeartbeat();
    return this.wss;
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeatSweep();
    }, this.heartbeatIntervalMs);

    if (typeof this.heartbeatTimer.unref === "function") {
      this.heartbeatTimer.unref();
    }
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  runHeartbeatSweep() {
    for (const clients of this.subscribers.values()) {
      for (const client of Array.from(clients)) {
        if (client.mode === "closed") {
          this.removeClient(client);
          continue;
        }

        if (!client.isAlive) {
          this.removeClient(client);
          try {
            client.ws.terminate();
          } catch {
            // Connection may already be destroyed.
          }
          continue;
        }

        client.isAlive = false;
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.ping();
          } else {
            this.removeClient(client);
          }
        } catch {
          this.removeClient(client);
        }
      }
    }
  }

  addClient(client) {
    let set = this.subscribers.get(client.matchId);
    if (!set) {
      set = new Set();
      this.subscribers.set(client.matchId, set);
    }
    set.add(client);
  }

  removeClient(client) {
    client.mode = "closed";
    client.replayBuffer = [];

    const set = this.subscribers.get(client.matchId);
    if (set) {
      set.delete(client);
      if (set.size === 0) {
        this.subscribers.delete(client.matchId);
      }
    }
  }

  getClientCount(matchId) {
    if (matchId === undefined) {
      let total = 0;
      for (const set of this.subscribers.values()) {
        total += set.size;
      }
      return total;
    }
    const set = this.subscribers.get(matchId);
    return set ? set.size : 0;
  }

  safeClose(ws, code, reason) {
    try {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(code, reason);
      }
    } catch {
      try {
        ws.terminate();
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  safeSendEvent(client, event, serializedOverride) {
    if (
      client.mode === "closed" ||
      client.ws.readyState !== WebSocket.OPEN
    ) {
      this.removeClient(client);
      return false;
    }

    if (client.ws.bufferedAmount > this.maxBufferedAmountBytes) {
      this.removeClient(client);
      this.safeClose(
        client.ws,
        CLOSE_CODE_TRY_AGAIN_LATER,
        "Client too slow; reconnect to replay missed balls.",
      );
      return false;
    }

    const payload = serializedOverride ?? JSON.stringify(event);
    try {
      client.ws.send(payload, (error) => {
        if (error) {
          this.removeClient(client);
        }
      });
      return true;
    } catch {
      this.removeClient(client);
      return false;
    }
  }

  async handleConnection(ws, req) {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      this.safeClose(ws, CLOSE_CODE_POLICY_VIOLATION, "Invalid WebSocket URL.");
      return;
    }

    const matchId = url.searchParams.get("matchId");
    if (!isValidMatchId(matchId)) {
      this.safeClose(
        ws,
        CLOSE_CODE_POLICY_VIOLATION,
        "Invalid or missing matchId query parameter.",
      );
      return;
    }

    const sinceResult = parseSinceParam(url.searchParams.get("since"));
    if (!sinceResult.valid) {
      this.safeClose(
        ws,
        CLOSE_CODE_POLICY_VIOLATION,
        "Invalid since query parameter. Must be a non-negative integer.",
      );
      return;
    }

    const since = sinceResult.value;

    // Step A: Subscribe immediately in replay mode BEFORE any async DB calls
    // so live events persisted during replay are buffered instead of lost.
    const client = {
      ws,
      matchId,
      since,
      mode: "replaying",
      replayBuffer: [],
      lastSentSeq: since,
      isAlive: true,
      bufferedOverflow: false,
    };

    this.addClient(client);

    ws.on("pong", () => {
      client.isAlive = true;
    });

    ws.on("close", () => {
      this.removeClient(client);
    });

    ws.on("error", (error) => {
      this.logger.error(
        `[WebSocket:${matchId}] Client error: ${error?.name || "Error"}`,
      );
      this.removeClient(client);
    });

    try {
      const exists = await this.matchExists(matchId);
      if (client.mode === "closed") {
        return;
      }
      if (!exists) {
        this.removeClient(client);
        this.safeClose(ws, CLOSE_CODE_MATCH_NOT_FOUND, "Match not found.");
        return;
      }

      // Step B: Capture the highest persisted sequence number for this match.
      const highWaterMark = await this.getHighWaterMark(matchId);
      if (client.mode === "closed") {
        return;
      }

      // Steps C & D: Replay persisted balls strictly in (since, highWaterMark], ascending.
      if (since < highWaterMark) {
        let cursor = since;
        while (cursor < highWaterMark && client.mode === "replaying") {
          const page = await this.fetchMissedBalls({
            matchId,
            afterSeq: cursor,
            upToSeq: highWaterMark,
            limit: this.replayPageSize,
          });

          if (client.mode !== "replaying" || client.bufferedOverflow) {
            return;
          }

          if (!Array.isArray(page) || page.length === 0) {
            break;
          }

          for (const ball of page) {
            if (client.mode !== "replaying" || client.bufferedOverflow) {
              return;
            }
            if (ball.seq <= client.lastSentSeq || ball.seq > highWaterMark) {
              continue;
            }
            const event = formatBallEvent(ball);
            const sent = this.safeSendEvent(client, event);
            if (!sent) {
              return;
            }
            client.lastSentSeq = ball.seq;
            cursor = ball.seq;
          }

          if (page.length < this.replayPageSize) {
            break;
          }
        }
      }

      // Step E & F: Flush buffered live events synchronously (no await in this block)
      // and atomically transition to live mode so no event can slip between flush & live.
      if (client.mode !== "replaying" || client.bufferedOverflow) {
        return;
      }

      const buffered = client.replayBuffer;
      client.replayBuffer = [];
      buffered.sort((a, b) => a.seq - b.seq);

      for (const event of buffered) {
        if (event.seq <= highWaterMark || event.seq <= client.lastSentSeq) {
          continue;
        }
        const sent = this.safeSendEvent(client, event);
        if (!sent) {
          return;
        }
        client.lastSentSeq = event.seq;
      }

      client.mode = "live";
    } catch (error) {
      this.logger.error(
        `[WebSocket:${matchId}] Replay failed: ${error?.name || "Error"}`,
      );
      this.removeClient(client);
      this.safeClose(
        ws,
        CLOSE_CODE_INTERNAL_ERROR,
        "Replay failed. Please reconnect.",
      );
    }
  }

  /**
   * Publishes a persisted ball event to all subscribers for its match.
   * Must only be called AFTER the ball and match update are safely persisted.
   * Never throws into the caller (e.g., simulator loop).
   */
  publishBall(ball, matchSnapshot = undefined) {
    try {
      if (!ball || !isValidMatchId(ball.matchId) || !Number.isInteger(ball.seq)) {
        return;
      }

      const set = this.subscribers.get(ball.matchId);
      if (!set || set.size === 0) {
        return;
      }

      const event = formatBallEvent(ball, matchSnapshot);
      const serialized = JSON.stringify(event);

      for (const client of Array.from(set)) {
        if (client.mode === "closed") {
          this.removeClient(client);
          continue;
        }

        if (client.mode === "replaying") {
          if (client.replayBuffer.length >= this.maxReplayBufferSize) {
            client.bufferedOverflow = true;
            this.removeClient(client);
            this.safeClose(
              client.ws,
              CLOSE_CODE_TRY_AGAIN_LATER,
              "Replay buffer overflow; reconnect to catch up.",
            );
            continue;
          }
          client.replayBuffer.push(event);
          continue;
        }

        // Live client: skip already-sent / duplicate sequences.
        if (event.seq <= client.lastSentSeq) {
          continue;
        }

        const sent = this.safeSendEvent(client, event, serialized);
        if (sent) {
          client.lastSentSeq = event.seq;
        }
      }
    } catch (error) {
      this.logger.error(
        `[WebSocket] publishBall failed: ${error?.name || "Error"}`,
      );
    }
  }

  /**
   * Broadcasts non-ball auxiliary events (e.g., chat_message, leaderboard_updated)
   * over the existing match WebSocket without affecting ball sequence replay state.
   */
  publishEvent(matchId, eventPayload) {
    try {
      if (!isValidMatchId(matchId) || !eventPayload || typeof eventPayload !== "object") {
        return;
      }

      const set = this.subscribers.get(matchId);
      if (!set || set.size === 0) {
        return;
      }

      const serialized = JSON.stringify(eventPayload);
      for (const client of Array.from(set)) {
        if (client.mode === "closed") {
          this.removeClient(client);
          continue;
        }
        if (client.mode !== "live") {
          continue;
        }
        this.safeSendEvent(client, eventPayload, serialized);
      }
    } catch (error) {
      this.logger.error(
        `[WebSocket] publishEvent failed: ${error?.name || "Error"}`,
      );
    }
  }

  async close() {
    this.stopHeartbeat();

    for (const set of Array.from(this.subscribers.values())) {
      for (const client of Array.from(set)) {
        this.removeClient(client);
        this.safeClose(
          client.ws,
          CLOSE_CODE_GOING_AWAY,
          "Server shutting down.",
        );
      }
    }

    if (!this.wss) {
      return;
    }

    const activeServer = this.wss;
    this.wss = null;
    await new Promise((resolve) => {
      activeServer.close(() => resolve());
    });
  }
}

const websocketService = new MatchWebSocketService();

module.exports = websocketService;
module.exports.WS_PATH = WS_PATH;
module.exports.CLOSE_CODE_NORMAL = CLOSE_CODE_NORMAL;
module.exports.CLOSE_CODE_GOING_AWAY = CLOSE_CODE_GOING_AWAY;
module.exports.CLOSE_CODE_POLICY_VIOLATION = CLOSE_CODE_POLICY_VIOLATION;
module.exports.CLOSE_CODE_INTERNAL_ERROR = CLOSE_CODE_INTERNAL_ERROR;
module.exports.CLOSE_CODE_TRY_AGAIN_LATER = CLOSE_CODE_TRY_AGAIN_LATER;
module.exports.CLOSE_CODE_MATCH_NOT_FOUND = CLOSE_CODE_MATCH_NOT_FOUND;
module.exports.MatchWebSocketService = MatchWebSocketService;
module.exports.formatBallEvent = formatBallEvent;
module.exports.formatMatchSnapshot = formatMatchSnapshot;
module.exports.isValidMatchId = isValidMatchId;
module.exports.parseSinceParam = parseSinceParam;
