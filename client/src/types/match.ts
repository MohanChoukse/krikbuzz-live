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
  continuousCycles?: boolean
  cycleNumber?: number
  lastCompletedCycleResult?: string | null
  maxInnings?: number
  maxOvers?: number
  currentInnings: number
  firstInningsScore?: number | null
  target?: number | null
  result?: string | null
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
  cycleNumber?: number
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
  continuousCycles?: boolean
  cycleNumber?: number
  lastCompletedCycleResult?: string | null
  maxInnings?: number
  maxOvers?: number
  currentInnings: number
  firstInningsScore?: number | null
  target?: number | null
  result?: string | null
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

export type PredictionBucket = '0-5' | '6-10' | '11+'

export interface ChatMessageRecord {
  id?: string
  matchId: string
  userId?: string
  username: string
  message: string
  createdAt: string
}

export interface PredictionRecord {
  id?: string
  matchId: string
  cycleNumber?: number
  userId?: string
  username: string
  innings: number
  over: number
  bucket: PredictionBucket
  scored: boolean
  actualRuns: number | null
  actualBucket: PredictionBucket | null
  pointsAwarded: number
  isExact: boolean
  scoredAt: string | null
  createdAt: string
}

export interface LeaderboardEntry {
  rank: number
  userId: string
  username: string
  totalPoints: number
  correctPredictions: number
  scoredPredictions?: number
  totalPredictions: number
}

export interface ChatListResponse {
  success: boolean
  matchId: string
  count: number
  messages: ChatMessageRecord[]
}

export interface PostChatResponse {
  success: boolean
  message: ChatMessageRecord
}

export interface SubmitPredictionResponse {
  success: boolean
  prediction: PredictionRecord
}

export interface MyPredictionsResponse {
  success: boolean
  matchId: string
  count: number
  predictions: PredictionRecord[]
}

export interface LeaderboardResponse {
  success: boolean
  matchId: string
  cycleNumber?: number | null
  count: number
  leaderboard: LeaderboardEntry[]
}

export interface AIProviderStatus {
  provider: 'gemini' | string
  moduleName?: string
  quotaGroup?: string
  model?: string
  available: boolean
  keyConfigured?: boolean
  activeCredential?: string | null
  primaryAvailable?: boolean
  fallbackConfigured?: boolean
  fallbackAvailable?: boolean
  cooldownRemainingSeconds?: number
  cooldownSource?: 'provider' | 'local_fallback' | null
  quotaCategory?: string | null
  serverReachable?: boolean
  modelInstalled?: boolean
  latencyMs?: number
  errorCode?: string | null
  message?: string
  checkedAt?: string
}

export interface AIStatusResponse {
  success: boolean
  ai: AIProviderStatus
}

export type AIStatusModule =
  | 'commentary'
  | 'ask_match'
  | 'chat_moderation'
  | 'match_summary'

export type CommentaryStatus = 'pending' | 'processing' | 'completed' | 'failed'
export type CommentarySource =
  | 'primary_ai'
  | 'fallback_provider_ai'
  | 'rule_based'

export interface CommentaryRecord {
  id?: string
  matchId: string
  ballId?: string
  cycleNumber?: number
  seq: number
  innings: number
  over: number
  ball: number
  text: string
  fallbackText?: string
  isFallback?: boolean
  source?: CommentarySource | null
  credentialLabel?: string | null
  status: CommentaryStatus
  errorCode: string | null
  generatedAt: string | null
  createdAt?: string
}

export interface CommentaryStats {
  completedCount: number
  primaryCount: number
  fallbackCount: number
  ruleBasedCount: number
}

export interface CommentaryListResponse {
  success: boolean
  matchId: string
  order: 'asc' | 'desc'
  sinceSeq: number
  limit: number
  count: number
  stats?: CommentaryStats
  commentary: CommentaryRecord[]
}

export interface AskMatchResponse {
  success: boolean
  answer: string
  matchId: string
  contextAvailable: boolean
}

export type AuxiliaryWebSocketEvent =
  | {
      type: 'chat_message'
      matchId: string
      message: ChatMessageRecord
    }
  | {
      type: 'leaderboard_updated'
      matchId: string
      innings: number
      over: number
      scoredCount?: number
      totalRuns?: number
      actualBucket?: PredictionBucket | null
    }
  | {
      type: 'commentary'
      matchId: string
      cycleNumber?: number
      seq: number
      innings: number
      over: number
      ball: number
      text: string
      fallbackText?: string
      isFallback?: boolean
      source?: CommentarySource
      credentialLabel?: string | null
      status: CommentaryStatus
      errorCode?: string | null
      generatedAt: string | null
    }
  | {
      type: 'cycle_started'
      matchId: string
      previousCycleNumber: number
      cycleNumber: number
      previousCycleResult: string | null
      seq?: number
    }
