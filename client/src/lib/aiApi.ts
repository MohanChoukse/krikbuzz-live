import { apiRequest } from './api'
import type {
  AIProviderStatus,
  AIStatusResponse,
  AskMatchResponse,
  CommentaryListResponse,
  AIStatusModule,
} from '../types/match'

export function getAIStatusLabel(status: AIProviderStatus): string {
  if (status.available && status.activeCredential === 'Commentary Fallback') {
    return `${status.provider} fallback active`
  }
  const state = status.available
    ? 'ready'
    : status.errorCode === 'rate_limited'
      ? 'rate-limited'
      : 'offline'
  const cooldown =
    !status.available &&
    status.cooldownRemainingSeconds &&
    status.cooldownRemainingSeconds > 0
      ? ` · ${status.cooldownRemainingSeconds}s`
      : ''
  return `${status.provider} ${state}${cooldown}`
}

export function fetchAIStatus(
  moduleName: AIStatusModule = 'commentary',
): Promise<AIStatusResponse> {
  return apiRequest<AIStatusResponse>(
    `/ai/status?module=${encodeURIComponent(moduleName)}`,
  )
}

export function fetchCommentary(
  matchId: string,
  { sinceSeq = 0, limit = 50, order = 'desc' }: { sinceSeq?: number; limit?: number; order?: 'asc' | 'desc' } = {},
): Promise<CommentaryListResponse> {
  const params = new URLSearchParams({
    sinceSeq: String(sinceSeq),
    limit: String(limit),
    order,
  })
  return apiRequest<CommentaryListResponse>(
    `/matches/${encodeURIComponent(matchId)}/commentary?${params.toString()}`,
  )
}

export function askMatchQuestion(
  matchId: string,
  question: string,
): Promise<AskMatchResponse> {
  return apiRequest<AskMatchResponse>(
    `/matches/${encodeURIComponent(matchId)}/ask`,
    {
      method: 'POST',
      body: JSON.stringify({ question }),
    },
  )
}
