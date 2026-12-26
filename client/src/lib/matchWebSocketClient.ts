import type {
  AuxiliaryWebSocketEvent,
  BallRecord,
  BallWebSocketEvent,
  ConnectionStatus,
  ExtraType,
  MatchSnapshot,
} from '../types/match'

export const RECONNECT_BACKOFF_DELAYS_MS = [
  1000,
  2000,
  4000,
  8000,
  16000,
  30000,
] as const

export const DEFAULT_STABLE_CONNECTION_MS = 5000
const VALID_EXTRA_TYPES = new Set<string>([
  'none',
  'wide',
  'no-ball',
  'bye',
  'leg-bye',
])

export interface WebSocketLike {
  readonly readyState: number
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
  close(code?: number, reason?: string): void
}

export interface LocationLike {
  protocol: string
  host: string
}

export interface BuildWebSocketUrlOptions {
  matchId: string
  since: number
  wsBaseUrl?: string
  apiBaseUrl?: string
  location?: LocationLike
}

/**
 * Builds the standard WebSocket URL (`/ws?matchId=...&since=...`).
 * Automatically upgrades to `wss://` when the page is served over HTTPS
 * and avoids hardcoding localhost in production.
 */
export function buildWebSocketUrl({
  matchId,
  since,
  wsBaseUrl,
  apiBaseUrl,
  location,
}: BuildWebSocketUrlOptions): string {
  const safeSince = Number.isSafeInteger(since) && since >= 0 ? since : 0
  const pageProtocol =
    location?.protocol ??
    (typeof window !== 'undefined' ? window.location.protocol : 'http:')
  const pageHost =
    location?.host ??
    (typeof window !== 'undefined' ? window.location.host : '')
  const requireSecure = pageProtocol === 'https:'

  let base: URL
  if (wsBaseUrl && wsBaseUrl.trim().length > 0) {
    base = new URL(wsBaseUrl.trim())
    if (requireSecure && base.protocol === 'ws:') {
      base.protocol = 'wss:'
    }
    if (!base.pathname || base.pathname === '/') {
      base.pathname = '/ws'
    }
  } else if (apiBaseUrl && /^https?:\/\//i.test(apiBaseUrl.trim())) {
    const parsedApi = new URL(apiBaseUrl.trim())
    const wsProtocol =
      requireSecure || parsedApi.protocol === 'https:' ? 'wss:' : 'ws:'
    const strippedPath = parsedApi.pathname
      .replace(/\/+$/, '')
      .replace(/\/api$/i, '')
    base = new URL(`${wsProtocol}//${parsedApi.host}${strippedPath}/ws`)
  } else {
    const wsProtocol = requireSecure ? 'wss:' : 'ws:'
    base = new URL(`${wsProtocol}//${pageHost}/ws`)
  }

  base.search = ''
  base.searchParams.set('matchId', matchId)
  base.searchParams.set('since', String(safeSince))
  return base.toString()
}

export function getReconnectDelayMs(attempt: number): number {
  const index = Math.max(
    0,
    Math.min(RECONNECT_BACKOFF_DELAYS_MS.length - 1, Math.floor(attempt)),
  )
  return RECONNECT_BACKOFF_DELAYS_MS[index]
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isValidMatchSnapshot(value: unknown): value is MatchSnapshot {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.matchId === 'string' &&
    isNonNegativeInt(candidate.score) &&
    isNonNegativeInt(candidate.wickets) &&
    isNonNegativeInt(candidate.legalBalls) &&
    typeof candidate.currentOver === 'string' &&
    typeof candidate.currentRunRate === 'number' &&
    Number.isFinite(candidate.currentRunRate) &&
    typeof candidate.battingTeam === 'string' &&
    typeof candidate.bowlingTeam === 'string' &&
    typeof candidate.currentBatsman === 'string' &&
    typeof candidate.currentBowler === 'string' &&
    isNonNegativeInt(candidate.lastSeq) &&
    Boolean(candidate.extras) &&
    typeof candidate.extras === 'object'
  )
}

function computeFallbackSummary(
  runs: number,
  extras: number,
  extraType: ExtraType,
  wicket: boolean,
  wicketType: string | null,
): string {
  if (wicket) {
    const label = wicketType ? wicketType.replace(/-/g, ' ') : 'out'
    return `WICKET (${label})`
  }
  if (extraType === 'wide') return extras > 1 ? `${extras} wides` : 'Wide'
  if (extraType === 'no-ball') return runs > 0 ? `No-ball + ${runs}` : 'No-ball'
  if (extraType === 'bye') return `${extras} bye${extras === 1 ? '' : 's'}`
  if (extraType === 'leg-bye') return `${extras} leg bye${extras === 1 ? '' : 's'}`
  if (runs === 0) return 'Dot ball'
  if (runs === 4) return 'Four!'
  if (runs === 6) return 'Six!'
  return `${runs} run${runs === 1 ? '' : 's'}`
}

/**
 * Validates and parses an incoming WebSocket message payload.
 * Returns null if the message is malformed or belongs to a different match.
 */
export function parseBallEventMessage(
  rawData: unknown,
  expectedMatchId: string,
): BallWebSocketEvent | null {
  if (typeof rawData !== 'string') {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') {
    return null
  }

  const msg = parsed as Record<string, unknown>
  if (msg.type !== 'ball') return null
  if (msg.matchId !== expectedMatchId) return null
  if (!isPositiveInt(msg.seq)) return null
  if (!isPositiveInt(msg.innings)) return null
  if (!isNonNegativeInt(msg.over)) return null
  if (!isPositiveInt(msg.ball) || msg.ball > 6) return null
  if (typeof msg.batter !== 'string' || typeof msg.bowler !== 'string') {
    return null
  }
  if (!isNonNegativeInt(msg.runs) || !isNonNegativeInt(msg.extras)) {
    return null
  }
  if (typeof msg.extraType !== 'string' || !VALID_EXTRA_TYPES.has(msg.extraType)) {
    return null
  }
  if (typeof msg.wicket !== 'boolean') return null
  if (typeof msg.legalDelivery !== 'boolean') return null
  if (!isNonNegativeInt(msg.totalRuns)) return null
  if (typeof msg.timestamp !== 'string') return null

  const extraType = msg.extraType as ExtraType
  const wicketType = typeof msg.wicketType === 'string' ? msg.wicketType : null
  const summary =
    typeof msg.summary === 'string' && msg.summary.length > 0
      ? msg.summary
      : computeFallbackSummary(
          msg.runs,
          msg.extras,
          extraType,
          msg.wicket,
          wicketType,
        )

  const event: BallWebSocketEvent = {
    type: 'ball',
    matchId: expectedMatchId,
    ...(isPositiveInt(msg.cycleNumber) ? { cycleNumber: msg.cycleNumber } : {}),
    seq: msg.seq,
    innings: msg.innings,
    over: msg.over,
    ball: msg.ball,
    batter: msg.batter,
    bowler: msg.bowler,
    runs: msg.runs,
    extras: msg.extras,
    extraType,
    wicket: msg.wicket,
    wicketType,
    legalDelivery: msg.legalDelivery,
    totalRuns: msg.totalRuns,
    summary,
    timestamp: msg.timestamp,
  }

  if (isValidMatchSnapshot(msg.matchSnapshot)) {
    event.matchSnapshot = msg.matchSnapshot
  }

  return event
}

export function parseAuxiliaryEventMessage(
  rawData: unknown,
  expectedMatchId: string,
): AuxiliaryWebSocketEvent | null {
  if (typeof rawData !== 'string') {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') {
    return null
  }
  const msg = parsed as Record<string, unknown>
  if (msg.matchId !== expectedMatchId) {
    return null
  }

  if (msg.type === 'chat_message' && msg.message && typeof msg.message === 'object') {
    const m = msg.message as Record<string, unknown>
    if (
      typeof m.username === 'string' &&
      typeof m.message === 'string' &&
      typeof m.createdAt === 'string'
    ) {
      return {
        type: 'chat_message',
        matchId: expectedMatchId,
        message: {
          id: typeof m.id === 'string' ? m.id : undefined,
          matchId: expectedMatchId,
          userId: typeof m.userId === 'string' ? m.userId : undefined,
          username: m.username,
          message: m.message,
          createdAt: m.createdAt,
        },
      }
    }
  }

  if (
    msg.type === 'leaderboard_updated' &&
    isPositiveInt(msg.innings) &&
    isNonNegativeInt(msg.over)
  ) {
    return {
      type: 'leaderboard_updated',
      matchId: expectedMatchId,
      innings: msg.innings,
      over: msg.over,
      scoredCount: typeof msg.scoredCount === 'number' ? msg.scoredCount : undefined,
      totalRuns: typeof msg.totalRuns === 'number' ? msg.totalRuns : undefined,
      actualBucket:
        msg.actualBucket === '0-5' ||
        msg.actualBucket === '6-10' ||
        msg.actualBucket === '11+'
          ? msg.actualBucket
          : null,
    }
  }

  if (
    msg.type === 'commentary' &&
    isPositiveInt(msg.seq) &&
    isPositiveInt(msg.innings) &&
    isNonNegativeInt(msg.over) &&
    isPositiveInt(msg.ball) &&
    msg.ball <= 6 &&
    typeof msg.text === 'string' &&
      (msg.fallbackText === undefined || typeof msg.fallbackText === 'string') &&
    (msg.status === 'pending' ||
      msg.status === 'processing' ||
      msg.status === 'completed' ||
      msg.status === 'failed')
  ) {
    return {
      type: 'commentary',
      matchId: expectedMatchId,
      ...(isPositiveInt(msg.cycleNumber) ? { cycleNumber: msg.cycleNumber } : {}),
      seq: msg.seq,
      innings: msg.innings,
      over: msg.over,
      ball: msg.ball,
      text: msg.text,
      ...(typeof msg.fallbackText === 'string'
        ? { fallbackText: msg.fallbackText }
        : {}),
      ...(typeof msg.isFallback === 'boolean'
        ? { isFallback: msg.isFallback }
        : {}),
      ...(msg.source === 'primary_ai' ||
      msg.source === 'fallback_provider_ai' ||
      msg.source === 'rule_based'
        ? { source: msg.source }
        : {}),
      ...(typeof msg.credentialLabel === 'string'
        ? { credentialLabel: msg.credentialLabel }
        : {}),
      status: msg.status,
      errorCode: typeof msg.errorCode === 'string' ? msg.errorCode : null,
      generatedAt: typeof msg.generatedAt === 'string' ? msg.generatedAt : null,
    }
  }

  if (
    msg.type === 'cycle_started' &&
    isPositiveInt(msg.previousCycleNumber) &&
    isPositiveInt(msg.cycleNumber)
  ) {
    return {
      type: 'cycle_started',
      matchId: expectedMatchId,
      previousCycleNumber: msg.previousCycleNumber,
      cycleNumber: msg.cycleNumber,
      previousCycleResult:
        typeof msg.previousCycleResult === 'string'
          ? msg.previousCycleResult
          : null,
      ...(isPositiveInt(msg.seq) ? { seq: msg.seq } : {}),
    }
  }

  return null
}

export interface MatchWebSocketControllerOptions {
  matchId: string
  initialSeq: number
  wsBaseUrl?: string
  apiBaseUrl?: string
  location?: LocationLike
  stableConnectionMs?: number
  createWebSocket?: (url: string) => WebSocketLike
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void
  onStatusChange?: (status: ConnectionStatus, reconnectAttempt: number) => void
  onBallEvent?: (event: BallWebSocketEvent) => void
  onAuxiliaryEvent?: (event: AuxiliaryWebSocketEvent) => void
  onGapDetected?: (info: { fromSeq: number; receivedSeq: number }) => void
  recoverMissingBalls?: (fromSeq: number) => Promise<BallRecord[]>
}

export class MatchWebSocketController {
  private readonly matchId: string
  private readonly wsBaseUrl?: string
  private readonly apiBaseUrl?: string
  private readonly location?: LocationLike
  private readonly stableConnectionMs: number
  private readonly createWebSocket: (url: string) => WebSocketLike
  private readonly setTimer: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void
  private readonly onStatusChange?: (
    status: ConnectionStatus,
    reconnectAttempt: number,
  ) => void
  private readonly onBallEvent?: (event: BallWebSocketEvent) => void
  private readonly onAuxiliaryEvent?: (event: AuxiliaryWebSocketEvent) => void
  private readonly onGapDetected?: (info: {
    fromSeq: number
    receivedSeq: number
  }) => void
  private readonly recoverMissingBalls?: (fromSeq: number) => Promise<BallRecord[]>

  private socket: WebSocketLike | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stableTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private reconnectAttempt = 0
  private lastProcessedSeq = 0
  private status: ConnectionStatus = 'disconnected'
  private isRecovering = false
  private pendingEvents = new Map<number, BallWebSocketEvent>()

  constructor(options: MatchWebSocketControllerOptions) {
    this.matchId = options.matchId
    this.lastProcessedSeq =
      Number.isSafeInteger(options.initialSeq) && options.initialSeq >= 0
        ? options.initialSeq
        : 0
    this.wsBaseUrl = options.wsBaseUrl
    this.apiBaseUrl = options.apiBaseUrl
    this.location = options.location
    this.stableConnectionMs =
      options.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS
    this.createWebSocket =
      options.createWebSocket ??
      ((url) => new WebSocket(url) as unknown as WebSocketLike)
    this.setTimer = options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
    this.clearTimer = options.clearTimer ?? ((id) => globalThis.clearTimeout(id))
    this.onStatusChange = options.onStatusChange
    this.onBallEvent = options.onBallEvent
    this.onAuxiliaryEvent = options.onAuxiliaryEvent
    this.onGapDetected = options.onGapDetected
    this.recoverMissingBalls = options.recoverMissingBalls
  }

  getLastProcessedSeq(): number {
    return this.lastProcessedSeq
  }

  getStatus(): ConnectionStatus {
    return this.status
  }

  getReconnectAttempt(): number {
    return this.reconnectAttempt
  }

  advanceProcessedSeq(seq: number): void {
    if (Number.isSafeInteger(seq) && seq > this.lastProcessedSeq) {
      this.lastProcessedSeq = seq
    }
  }

  private setStatus(status: ConnectionStatus): void {
    this.status = status
    this.onStatusChange?.(status, this.reconnectAttempt)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      this.clearTimer(this.stableTimer)
      this.stableTimer = null
    }
  }

  private detachSocket(ws: WebSocketLike | null): void {
    if (!ws) return
    ws.onopen = null
    ws.onmessage = null
    ws.onerror = null
    ws.onclose = null
  }

  connect(): void {
    if (this.disposed) {
      return
    }
    this.clearReconnectTimer()

    if (this.socket) {
      // Avoid opening duplicate parallel sockets.
      return
    }

    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting')

    const url = buildWebSocketUrl({
      matchId: this.matchId,
      since: this.lastProcessedSeq,
      wsBaseUrl: this.wsBaseUrl,
      apiBaseUrl: this.apiBaseUrl,
      location: this.location,
    })

    let ws: WebSocketLike
    try {
      ws = this.createWebSocket(url)
    } catch {
      this.setStatus('error')
      this.scheduleReconnect()
      return
    }

    this.socket = ws

    ws.onopen = () => {
      if (this.disposed || this.socket !== ws) return
      this.setStatus('connected')
      this.clearStableTimer()
      this.stableTimer = this.setTimer(() => {
        this.stableTimer = null
        if (!this.disposed && this.status === 'connected') {
          this.reconnectAttempt = 0
          this.onStatusChange?.(this.status, this.reconnectAttempt)
        }
      }, this.stableConnectionMs)
    }

    ws.onmessage = (messageEvent) => {
      if (this.disposed || this.socket !== ws) return
      const parsed = parseBallEventMessage(messageEvent.data, this.matchId)
      if (parsed) {
        this.handleIncomingBall(parsed)
        return
      }
      const auxiliary = parseAuxiliaryEventMessage(
        messageEvent.data,
        this.matchId,
      )
      if (auxiliary) {
        this.onAuxiliaryEvent?.(auxiliary)
      }
    }

    ws.onerror = () => {
      if (this.disposed || this.socket !== ws) return
      this.setStatus('error')
    }

    ws.onclose = () => {
      if (this.socket !== ws) return
      this.detachSocket(ws)
      this.socket = null
      this.clearStableTimer()

      if (this.disposed) {
        this.setStatus('disconnected')
        return
      }

      if (this.status !== 'error') {
        this.setStatus('reconnecting')
      }
      this.scheduleReconnect()
    }
  }

  reconnectNow(): void {
    if (this.disposed) {
      return
    }
    this.clearReconnectTimer()
    this.clearStableTimer()

    if (this.socket) {
      const existing = this.socket
      this.detachSocket(existing)
      this.socket = null
      try {
        existing.close(1000, 'Manual reconnect')
      } catch {
        // Ignore close errors.
      }
    }

    this.reconnectAttempt = 0
    this.connect()
  }

  dispose(): void {
    this.disposed = true
    this.clearReconnectTimer()
    this.clearStableTimer()
    this.pendingEvents.clear()
    this.isRecovering = false

    if (this.socket) {
      const existing = this.socket
      this.detachSocket(existing)
      this.socket = null
      try {
        existing.close(1000, 'Component unmounted')
      } catch {
        // Ignore close errors.
      }
    }

    this.setStatus('disconnected')
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) {
      return
    }

    const delay = getReconnectDelayMs(this.reconnectAttempt)
    this.reconnectAttempt += 1

    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null
      if (!this.disposed) {
        this.connect()
      }
    }, delay)
  }

  private handleIncomingBall(event: BallWebSocketEvent): void {
    // Duplicate or stale event — ignore safely.
    if (event.seq <= this.lastProcessedSeq) {
      return
    }

    // While recovering a gap, hold newer events so ordering stays contiguous.
    if (this.isRecovering) {
      this.pendingEvents.set(event.seq, event)
      return
    }

    // Exact next expected sequence — process immediately.
    if (event.seq === this.lastProcessedSeq + 1) {
      this.lastProcessedSeq = event.seq
      this.onBallEvent?.(event)
      return
    }

    // Sequence gap detected (event.seq > lastProcessedSeq + 1).
    this.pendingEvents.set(event.seq, event)
    this.onGapDetected?.({
      fromSeq: this.lastProcessedSeq,
      receivedSeq: event.seq,
    })
    void this.runGapRecovery()
  }

  private async runGapRecovery(): Promise<void> {
    if (this.isRecovering || this.disposed) {
      return
    }
    this.isRecovering = true

    try {
      if (this.recoverMissingBalls) {
        const recovered = await this.recoverMissingBalls(this.lastProcessedSeq)
        if (this.disposed) {
          return
        }

        const sortedRecovered = [...recovered].sort((a, b) => a.seq - b.seq)
        for (const ball of sortedRecovered) {
          if (ball.seq <= this.lastProcessedSeq) {
            continue
          }
          if (ball.seq === this.lastProcessedSeq + 1) {
            this.lastProcessedSeq = ball.seq
            this.pendingEvents.delete(ball.seq)
            this.onBallEvent?.({
              ...ball,
              type: 'ball',
            })
          }
        }
      } else {
        // Fallback: force a controlled WebSocket reconnect from lastProcessedSeq.
        this.pendingEvents.clear()
        this.isRecovering = false
        this.forceReconnectKeepingBackoff()
        return
      }

      // Flush buffered events that are now contiguous after recovery.
      while (!this.disposed) {
        const nextExpected = this.lastProcessedSeq + 1
        const buffered = this.pendingEvents.get(nextExpected)
        if (!buffered) {
          break
        }
        this.pendingEvents.delete(nextExpected)
        this.lastProcessedSeq = buffered.seq
        this.onBallEvent?.(buffered)
      }

      // Discard stale buffered items already processed.
      for (const seq of Array.from(this.pendingEvents.keys())) {
        if (seq <= this.lastProcessedSeq) {
          this.pendingEvents.delete(seq)
        }
      }

      // If a gap still remains after REST recovery, trigger a clean WS replay reconnect.
      if (this.pendingEvents.size > 0 && !this.disposed) {
        this.pendingEvents.clear()
        this.forceReconnectKeepingBackoff()
      }
    } catch {
      this.pendingEvents.clear()
      if (!this.disposed) {
        this.forceReconnectKeepingBackoff()
      }
    } finally {
      this.isRecovering = false
    }
  }

  private forceReconnectKeepingBackoff(): void {
    if (this.disposed) return
    this.clearStableTimer()
    if (this.socket) {
      const existing = this.socket
      this.detachSocket(existing)
      this.socket = null
      try {
        existing.close(1000, 'Gap recovery reconnect')
      } catch {
        // Ignore close errors.
      }
    }
    this.setStatus('reconnecting')
    this.scheduleReconnect()
  }
}
