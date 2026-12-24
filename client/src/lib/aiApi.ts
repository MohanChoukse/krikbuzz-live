import { apiRequest } from './api'
import type {
  AskMatchResponse,
  CommentaryListResponse,
} from '../types/match'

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
