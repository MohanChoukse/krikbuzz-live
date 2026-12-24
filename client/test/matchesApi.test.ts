import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAndStartFreshMatch } from '../src/lib/matchesApi.ts'
import type { MatchDetails, SimulatorStatus } from '../src/types/match.ts'

function makeMatch(matchId: string): MatchDetails {
  return {
    matchId,
    title: 'India vs Australia',
    format: 'T20 Live Demo',
    venue: 'Melbourne Cricket Ground',
    teams: {
      home: { name: 'India', shortName: 'IND' },
      away: { name: 'Australia', shortName: 'AUS' },
    },
    status: 'live',
    currentInnings: 1,
    score: 0,
    batRuns: 0,
    wickets: 0,
    legalBalls: 0,
    totalDeliveries: 0,
    currentOver: '0.0',
    currentRunRate: 0,
    extras: { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 },
    battingTeam: 'India',
    bowlingTeam: 'Australia',
    currentBatsman: 'Rohit Sharma',
    nonStriker: 'Yashasvi Jaiswal',
    currentBowler: 'Mitchell Starc',
    lastSeq: 0,
    createdAt: '2026-12-24T10:00:00.000Z',
    updatedAt: '2026-12-24T10:00:00.000Z',
  }
}

function makeSimulator(matchId: string, running: boolean): SimulatorStatus {
  return {
    matchId,
    running,
    intervalMs: 3000,
    consecutiveErrors: 0,
    lastError: null,
    lastBallSeq: null,
    lastTickAt: null,
  }
}

test('createAndStartFreshMatch verifies simulator started and refreshes match list', async () => {
  const created = makeMatch('demo-2026-12-24-new')
  const archived = makeMatch('demo')
  archived.status = 'completed'
  let listCalls = 0

  const result = await createAndStartFreshMatch(
    { title: 'India vs Australia', maxOvers: 20 },
    {
      createFn: async (opts) => {
        assert.equal(opts.startSimulator, true)
        return {
          success: true,
          match: created,
          simulator: makeSimulator(created.matchId, true),
        }
      },
      listFn: async () => {
        listCalls += 1
        return {
          success: true,
          count: 2,
          matches: [created, archived],
        }
      },
    },
  )

  assert.equal(result.matchId, created.matchId)
  assert.equal(listCalls, 1)
  assert.equal(result.refreshedMatches.length, 2)
})

test('createAndStartFreshMatch throws clear error if simulator did not start', async () => {
  const created = makeMatch('demo-not-started')
  await assert.rejects(
    () =>
      createAndStartFreshMatch(
        { startSimulator: true },
        {
          createFn: async () => ({
            success: true,
            match: created,
            simulator: makeSimulator(created.matchId, false),
          }),
          listFn: async () => ({ success: true, count: 1, matches: [created] }),
        },
      ),
    /simulator did not start automatically/i,
  )
})

test('createAndStartFreshMatch propagates API errors without faking success', async () => {
  await assert.rejects(
    () =>
      createAndStartFreshMatch(
        { matchId: 'dup-id' },
        {
          createFn: async () => {
            throw new Error('Match already exists.')
          },
        },
      ),
    /Match already exists\./,
  )
})
