import { apiRequest } from './api'
import type {
  ChatListResponse,
  LeaderboardResponse,
  MyPredictionsResponse,
  PostChatResponse,
  PredictionBucket,
  SubmitPredictionResponse,
} from '../types/match'

export function fetchChatMessages(
  matchId: string,
  limit = 50,
): Promise<ChatListResponse> {
  return apiRequest<ChatListResponse>(
    `/matches/${encodeURIComponent(matchId)}/chat?limit=${encodeURIComponent(String(limit))}`,
  )
}

export function sendChatMessage(
  matchId: string,
  message: string,
): Promise<PostChatResponse> {
  return apiRequest<PostChatResponse>(
    `/matches/${encodeURIComponent(matchId)}/chat`,
    {
      method: 'POST',
      body: JSON.stringify({ message }),
    },
  )
}

export function submitOverPrediction(
  matchId: string,
  payload: {
    cycleNumber?: number
    innings: number
    over: number
    bucket: PredictionBucket
  },
): Promise<SubmitPredictionResponse> {
  return apiRequest<SubmitPredictionResponse>(
    `/matches/${encodeURIComponent(matchId)}/predictions`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  )
}

export function fetchMyPredictions(
  matchId: string,
): Promise<MyPredictionsResponse> {
  return apiRequest<MyPredictionsResponse>(
    `/matches/${encodeURIComponent(matchId)}/predictions/me`,
  )
}

export function fetchLeaderboard(
  matchId: string,
  limit = 50,
  cycleNumber?: number | null,
): Promise<LeaderboardResponse> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (typeof cycleNumber === 'number' && Number.isInteger(cycleNumber) && cycleNumber >= 1) {
    params.set('cycleNumber', String(cycleNumber))
  }
  return apiRequest<LeaderboardResponse>(
    `/matches/${encodeURIComponent(matchId)}/leaderboard?${params.toString()}`,
  )
}
