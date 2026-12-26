import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getLiveBallAnnouncement } from '../src/lib/liveAnnouncement.ts'
import type { BallWebSocketEvent } from '../src/types/match.ts'

const baseEvent: BallWebSocketEvent = {
  type: 'ball', matchId: 'm1', seq: 1, innings: 1, over: 2, ball: 3,
  batter: 'Batter', bowler: 'Bowler', runs: 0, extras: 0, extraType: 'none',
  wicket: false, wicketType: null, legalDelivery: true, totalRuns: 0,
  summary: 'Dot ball', timestamp: '2026-01-01T00:00:00.000Z',
}

test('live announcements skip routine balls and announce boundaries and wickets', () => {
  assert.equal(getLiveBallAnnouncement(baseEvent), '')
  assert.match(getLiveBallAnnouncement({ ...baseEvent, totalRuns: 6 }), /Six runs/)
  assert.match(getLiveBallAnnouncement({ ...baseEvent, wicket: true, wicketType: 'bowled' }), /Wicket, bowled/)
})
