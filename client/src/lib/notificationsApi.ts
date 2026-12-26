import { apiRequest } from './api'

export interface NotificationStatusResponse {
  success: boolean
  notifications: {
    configured: boolean
    publicKey: string | null
    subscribed: boolean
    deviceCount: number
    allMatches: boolean
    matchIds: string[]
    subscribedToMatch: boolean
  }
}

export interface SubscribeNotificationResponse {
  success: boolean
  subscription: {
    id: string
    matchIds: string[]
    allMatches: boolean
    endpointHost: string
  }
}

export interface UnsubscribeNotificationResponse {
  success: boolean
  removedCount: number
}

export function fetchNotificationStatus(
  matchId?: string,
): Promise<NotificationStatusResponse> {
  const query = matchId ? `?matchId=${encodeURIComponent(matchId)}` : ''
  return apiRequest<NotificationStatusResponse>(
    `/notifications/status${query}`,
  )
}

export function subscribePushNotification(payload: {
  subscription: PushSubscriptionJSON
  matchId?: string
  allMatches?: boolean
}): Promise<SubscribeNotificationResponse> {
  return apiRequest<SubscribeNotificationResponse>(
    '/notifications/subscribe',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  )
}

export function unsubscribePushNotification(payload: {
  endpoint?: string
  matchId?: string
}): Promise<UnsubscribeNotificationResponse> {
  return apiRequest<UnsubscribeNotificationResponse>(
    '/notifications/unsubscribe',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  )
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = window.atob(base64)
  const outputArray = new Uint8Array(rawData.length)
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i)
  }
  return outputArray
}
