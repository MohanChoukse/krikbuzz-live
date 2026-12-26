import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MatchWebSocketController,
  RECONNECT_BACKOFF_DELAYS_MS,
  buildWebSocketUrl,
  getReconnectDelayMs,
  parseAuxiliaryEventMessage,
  parseBallEventMessage,
} from '../src/lib/matchWebSocketClient.ts'
import { resolveCommentaryDisplay } from '../src/lib/commentaryPresentation.ts'

class FakeWebSocket {
  url: string
  readyState = 0
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null
  closed = false

  constructor(url: string) {
    this.url = url
  }

  triggerOpen() {
    this.readyState = 1
    this.onopen?.({})
  }

  triggerMessage(payload: unknown) {
    this.onmessage?.({
      data: typeof payload === 'string' ? payload : JSON.stringify(payload),
    })
  }

  triggerError() {
    this.onerror?.({})
  }

  triggerClose(code = 1006, reason = 'dropped') {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  close(code = 1000, reason = '') {
    this.closed = true
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

function makeBallPayload(seq: number, matchId = 'demo') {
  return {
    type: 'ball',
    seq,
    matchId,
    innings: 1,
    over: Math.floor((seq - 1) / 6),
    ball: ((seq - 1) % 6) + 1,
    batter: 'Rohit Sharma',
    bowler: 'Mitchell Starc',
    runs: seq % 2 === 0 ? 4 : 1,
    extras: 0,
    extraType: 'none',
    wicket: false,
    wicketType: null,
    legalDelivery: true,
    totalRuns: seq % 2 === 0 ? 4 : 1,
    timestamp: '2026-12-23T01:20:00.000Z',
  }
}

function createFakeTimers() {
  let nextId = 1
  const scheduled = new Map<number, { fn: () => void; ms: number }>()

  return {
    scheduled,
    setTimer(fn: () => void, ms: number) {
      const id = nextId++
      scheduled.set(id, { fn, ms })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer(id: ReturnType<typeof setTimeout>) {
      scheduled.delete(id as unknown as number)
    },
    flushByDelay(ms: number) {
      for (const [id, entry] of Array.from(scheduled.entries())) {
        if (entry.ms === ms) {
          scheduled.delete(id)
          entry.fn()
        }
      }
    },
    flushNext() {
      const first = scheduled.entries().next()
      if (first.done) return null
      const [id, entry] = first.value
      scheduled.delete(id)
      entry.fn()
      return entry.ms
    },
  }
}

test('buildWebSocketUrl handles HTTP, HTTPS wss upgrade, and production defaults', () => {
  assert.equal(
    buildWebSocketUrl({
      matchId: 'demo',
      since: 100,
      apiBaseUrl: 'http://localhost:5000/api',
      location: { protocol: 'http:', host: 'localhost:5173' },
    }),
    'ws://localhost:5000/ws?matchId=demo&since=100',
  )

  assert.equal(
    buildWebSocketUrl({
      matchId: 'demo',
      since: 0,
      location: { protocol: 'https:', host: 'krikbuzz.example.com' },
    }),
    'wss://krikbuzz.example.com/ws?matchId=demo&since=0',
  )

  assert.equal(
    buildWebSocketUrl({
      matchId: 'demo',
      since: 5,
      wsBaseUrl: 'ws://api.example.com',
      location: { protocol: 'https:', host: 'krikbuzz.example.com' },
    }),
    'wss://api.example.com/ws?matchId=demo&since=5',
  )
})

test('parseBallEventMessage validates payloads strictly', () => {
  assert.ok(parseBallEventMessage(JSON.stringify(makeBallPayload(101)), 'demo'))
  assert.equal(parseBallEventMessage(JSON.stringify(makeBallPayload(101, 'other')), 'demo'), null)
  assert.equal(parseBallEventMessage(JSON.stringify({ type: 'ping' }), 'demo'), null)
  assert.equal(parseBallEventMessage('not-json', 'demo'), null)
  assert.equal(parseBallEventMessage(JSON.stringify({ ...makeBallPayload(1), seq: 0 }), 'demo'), null)
})

test('getReconnectDelayMs follows exponential backoff capped at 30s', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 10].map(getReconnectDelayMs),
    [...RECONNECT_BACKOFF_DELAYS_MS, 30000, 30000],
  )
})

test('connects, processes balls, deduplicates repeats, and recovers sequence gaps', async () => {
  const sockets: FakeWebSocket[] = []
  const timers = createFakeTimers()
  const received: number[] = []
  const statuses: string[] = []
  const gaps: Array<{ fromSeq: number; receivedSeq: number }> = []

  const controller = new MatchWebSocketController({
    matchId: 'demo',
    initialSeq: 100,
    apiBaseUrl: 'http://localhost:5000/api',
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStatusChange: (status) => statuses.push(status),
    onBallEvent: (event) => received.push(event.seq),
    onGapDetected: (info) => gaps.push(info),
    recoverMissingBalls: async (fromSeq) => {
      assert.equal(fromSeq, 101)
      return [
        { ...makeBallPayload(102), summary: 'Four!' },
        { ...makeBallPayload(103), summary: '1 run' },
      ]
    },
  })

  controller.connect()
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].url, 'ws://localhost:5000/ws?matchId=demo&since=100')
  assert.equal(statuses[statuses.length - 1], 'connecting')

  sockets[0].triggerOpen()
  assert.equal(statuses[statuses.length - 1], 'connected')

  // Exact next sequence
  sockets[0].triggerMessage(makeBallPayload(101))
  // Duplicate & stale ignored
  sockets[0].triggerMessage(makeBallPayload(101))
  sockets[0].triggerMessage(makeBallPayload(100))
  assert.deepEqual(received, [101])

  // Gap: 104 arrives while 102 and 103 are missing
  sockets[0].triggerMessage(makeBallPayload(104))
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(gaps, [{ fromSeq: 101, receivedSeq: 104 }])
  assert.deepEqual(received, [101, 102, 103, 104])
  assert.equal(controller.getLastProcessedSeq(), 104)

  controller.dispose()
  assert.equal(sockets[0].closed, true)
  assert.equal(statuses[statuses.length - 1], 'disconnected')
})

test('reconnects with latest seq, exponential backoff, single loop, and stops after dispose', () => {
  const sockets: FakeWebSocket[] = []
  const timers = createFakeTimers()
  const statuses: string[] = []

  const controller = new MatchWebSocketController({
    matchId: 'demo',
    initialSeq: 10,
    apiBaseUrl: 'http://localhost:5000/api',
    stableConnectionMs: 5000,
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStatusChange: (status) => statuses.push(status),
  })

  controller.connect()
  sockets[0].triggerOpen()
  sockets[0].triggerMessage(makeBallPayload(11))
  sockets[0].triggerMessage(makeBallPayload(12))
  assert.equal(controller.getLastProcessedSeq(), 12)

  // Drop connection #1 -> schedules 1000ms reconnect
  sockets[0].triggerError()
  assert.equal(statuses[statuses.length - 1], 'error')
  sockets[0].triggerClose()
  assert.equal(timers.scheduled.size, 1)
  assert.equal(timers.flushNext(), 1000)

  // Second socket reconnects with since=12!
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].url, 'ws://localhost:5000/ws?matchId=demo&since=12')
  // Duplicate connect() does not spawn parallel socket.
  controller.connect()
  assert.equal(sockets.length, 2)

  // Drop connection #2 before stable threshold -> 2000ms backoff
  sockets[1].triggerClose()
  assert.equal(statuses[statuses.length - 1], 'reconnecting')
  assert.equal(timers.flushNext(), 2000)

  // Drop connection #3 -> 4000ms backoff
  sockets[2].triggerClose()
  assert.equal(timers.flushNext(), 4000)

  // Connection #4 stays open past stable threshold -> backoff resets to 1000ms
  sockets[3].triggerOpen()
  timers.flushByDelay(5000)
  assert.equal(controller.getReconnectAttempt(), 0)
  sockets[3].triggerClose()
  assert.equal(timers.scheduled.values().next().value?.ms, 1000)

  // Dispose cancels pending reconnect timer and stops all future reconnects
  controller.dispose()
  assert.equal(timers.scheduled.size, 0)
  assert.equal(controller.getStatus(), 'disconnected')
})

test('parseAuxiliaryEventMessage validates chat_message and leaderboard_updated events', () => {
  const chatEvent = parseAuxiliaryEventMessage(
    JSON.stringify({
      type: 'chat_message',
      matchId: 'demo',
      message: {
        id: 'm1',
        username: 'Mohan',
        message: 'Go India!',
        createdAt: '2026-12-23T01:40:00.000Z',
      },
    }),
    'demo',
  )
  assert.equal(chatEvent?.type, 'chat_message')

  const lbEvent = parseAuxiliaryEventMessage(
    JSON.stringify({
      type: 'leaderboard_updated',
      matchId: 'demo',
      innings: 1,
      over: 4,
      scoredCount: 2,
      totalRuns: 8,
      actualBucket: '6-10',
    }),
    'demo',
  )
  assert.equal(lbEvent?.type, 'leaderboard_updated')

  assert.equal(
    parseAuxiliaryEventMessage(
      JSON.stringify({ type: 'leaderboard_updated', matchId: 'other', innings: 1, over: 4 }),
      'demo',
    ),
    null,
  )

  const commentaryEvent = parseAuxiliaryEventMessage(
    JSON.stringify({
      type: 'commentary',
      matchId: 'demo',
      cycleNumber: 2,
      seq: 12,
      innings: 1,
      over: 1,
      ball: 6,
      text: 'Cracking shot through extra cover for four!',
      credentialLabel: 'Commentary Fallback',
      status: 'completed',
      generatedAt: '2026-12-24T09:20:00.000Z',
    }),
    'demo',
  )
  assert.equal(commentaryEvent?.type, 'commentary')
  assert.equal(commentaryEvent?.cycleNumber, 2)
  assert.equal(commentaryEvent?.credentialLabel, 'Commentary Fallback')

  const fallbackEvent = parseAuxiliaryEventMessage(
    JSON.stringify({
      type: 'commentary', matchId: 'demo', cycleNumber: 2, seq: 27,
      innings: 1, over: 4, ball: 3, text: '',
      fallbackText: '[Rule-based] 4.3: Four!', isFallback: true,
      status: 'failed', generatedAt: null,
    }),
    'demo',
  )
  assert.equal(fallbackEvent?.type, 'commentary')
  if (fallbackEvent?.type === 'commentary') {
    assert.equal(fallbackEvent.seq, 27)
    assert.equal(fallbackEvent.fallbackText, '[Rule-based] 4.3: Four!')
    assert.equal(resolveCommentaryDisplay(fallbackEvent).kind, 'fallback')
    assert.equal(resolveCommentaryDisplay(fallbackEvent).text, '[Rule-based] 4.3: Four!')
  }

  const cycleEvent = parseAuxiliaryEventMessage(
    JSON.stringify({
      type: 'cycle_started',
      matchId: 'demo',
      previousCycleNumber: 1,
      cycleNumber: 2,
      previousCycleResult: 'Match tied.',
      seq: 25,
    }),
    'demo',
  )
  assert.equal(cycleEvent?.type, 'cycle_started')
  assert.equal(cycleEvent?.cycleNumber, 2)
  assert.equal(cycleEvent?.previousCycleNumber, 1)
  assert.equal(cycleEvent?.previousCycleResult, 'Match tied.')
})
