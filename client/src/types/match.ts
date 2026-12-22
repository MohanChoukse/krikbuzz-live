export type ExtraType = 'none' | 'wide' | 'no-ball' | 'bye' | 'leg-bye'

export interface TeamInfo {
  name: string
  shortName: string
}

export interface ExtrasBreakdown {
  total: number
  wides: number
  noBalls: number
  byes: number
  legByes: number
}

export interface MatchDetails {
  matchId: string
  title: string
  format: string
  venue: string
  teams: {
    home: TeamInfo
    away: TeamInfo
  }
  status: 'upcoming' | 'live' | 'completed'
  currentInnings: number
  score: number
  batRuns: number
  wickets: number
  legalBalls: number
  totalDeliveries: number
  currentOver: string
  currentRunRate: number
  extras: ExtrasBreakdown
  battingTeam: string
  bowlingTeam: string
  currentBatsman: string
  nonStriker: string
  currentBowler: string
  lastSeq: number
  createdAt: string
  updatedAt: string
}

export interface SimulatorStatus {
  matchId: string
  running: boolean
  inFlight?: boolean
  intervalMs: number
  consecutiveErrors: number
  lastError: string | null
  lastBallSeq: number | null
  lastTickAt: string | null
}

export interface BallRecord {
  id?: string
  matchId: string
  seq: number
  innings: number
  over: number
  ball: number
  batter: string
  bowler: string
  runs: number
  extras: number
  extraType: ExtraType
  wicket: boolean
  wicketType: string | null
  legalDelivery: boolean
  totalRuns: number
  summary: string
  timestamp: string
}

export interface MatchesResponse {
  success: boolean
  count: number
  matches: MatchDetails[]
}

export interface MatchResponse {
  success: boolean
  match: MatchDetails
  simulator: SimulatorStatus
}

export interface BallsResponse {
  success: boolean
  matchId: string
  since: number
  limit: number
  count: number
  hasMore: boolean
  balls: BallRecord[]
}

export type ConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error'

export interface MatchSnapshot {
  matchId: string
  status: 'upcoming' | 'live' | 'completed'
  currentInnings: number
  score: number
  batRuns: number
  wickets: number
  legalBalls: number
  totalDeliveries: number
  currentOver: string
  currentRunRate: number
  extras: ExtrasBreakdown
  battingTeam: string
  bowlingTeam: string
  currentBatsman: string
  nonStriker: string
  currentBowler: string
  lastSeq: number
  updatedAt: string
}

export interface BallWebSocketEvent extends BallRecord {
  type: 'ball'
  matchSnapshot?: MatchSnapshot
}
