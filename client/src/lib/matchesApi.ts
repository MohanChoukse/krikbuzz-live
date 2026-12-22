import { apiRequest } from './api'
import type {
  BallRecord,
  BallsResponse,
  MatchResponse,
  MatchesResponse,
} from '../types/match'

export function fetchMatches(): Promise<MatchesResponse> {
  return apiRequest<MatchesResponse>('/matches')
}

export function fetchMatch(matchId: string): Promise<MatchResponse> {
  return apiRequest<MatchResponse>(`/matches/${encodeURIComponent(matchId)}`)
}

export interface FetchBallsOptions {
  since?: number
  limit?: number
}

export function fetchMatchBalls(
  matchId: string,
  { since = 0, limit = 50 }: FetchBallsOptions = {},
): Promise<BallsResponse> {
  const params = new URLSearchParams({
    since: String(since),
    limit: String(limit),
  })
  return apiRequest<BallsResponse>(
    `/matches/${encodeURIComponent(matchId)}/balls?${params.toString()}`,
  )
}

/**
 * Merges incoming ball updates by unique monotonic `seq` in ascending order.
 * Shared helper ready for future WebSocket event/replay integration.
 */
export function mergeBallsBySeq(
  existing: BallRecord[],
  incoming: BallRecord[],
  maxStored = 200,
): BallRecord[] {
  if (incoming.length === 0) {
    return existing
  }

  const bySeq = new Map<number, BallRecord>()
  for (const ball of existing) {
    bySeq.set(ball.seq, ball)
  }
  for (const ball of incoming) {
    bySeq.set(ball.seq, ball)
  }

  const sorted = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq)
  return sorted.length > maxStored
    ? sorted.slice(sorted.length - maxStored)
    : sorted
}

export function getBallChipLabel(ball: BallRecord): string {
  if (ball.wicket) return 'W'
  if (ball.extraType === 'wide') return ball.extras > 1 ? `${ball.extras}Wd` : 'Wd'
  if (ball.extraType === 'no-ball') return ball.runs > 0 ? `Nb+${ball.runs}` : 'Nb'
  if (ball.extraType === 'bye') return `${ball.extras}B`
  if (ball.extraType === 'leg-bye') return `${ball.extras}Lb`
  return String(ball.runs)
}

export function getBallToneClass(ball: BallRecord): string {
  if (ball.wicket) return 'ball-wicket'
  if (ball.extraType === 'wide' || ball.extraType === 'no-ball') return 'ball-extra'
  if (ball.runs === 6) return 'ball-six'
  if (ball.runs === 4) return 'ball-four'
  if (ball.runs === 0 && ball.extras === 0) return 'ball-dot'
  return 'ball-run'
}
