import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  fetchNotificationStatus,
  subscribePushNotification,
  unsubscribePushNotification,
  urlBase64ToUint8Array,
} from '../../lib/notificationsApi'

interface NotificationSettingsCardProps {
  matchId: string
  isAuthenticated: boolean
}

type BrowserSupportState = 'supported' | 'unsupported'

function detectPushSupport(): BrowserSupportState {
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window)
  ) {
    return 'unsupported'
  }
  return 'supported'
}

export function NotificationSettingsCard({
  matchId,
  isAuthenticated,
}: NotificationSettingsCardProps) {
  const [support] = useState<BrowserSupportState>(() => detectPushSupport())
  const [permission, setPermission] = useState<NotificationPermission>(() =>
    typeof window !== 'undefined' && 'Notification' in window
      ? window.Notification.permission
      : 'default',
  )
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [publicKey, setPublicKey] = useState<string | null>(null)
  const [subscribedToMatch, setSubscribedToMatch] = useState(false)
  const [deviceCount, setDeviceCount] = useState(0)
  const [isLoading, setIsLoading] = useState(true)
  const [isUpdating, setIsUpdating] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const requestVersion = useRef(0)
  const updateLock = useRef(false)
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'error' | 'warning'
    text: string
  } | null>(null)

  const refreshStatus = useCallback(async () => {
    if (!isAuthenticated) return
    const version = ++requestVersion.current
    setIsLoading(true)
    setLoadError(null)
    try {
      const response = await fetchNotificationStatus(matchId)
      if (version !== requestVersion.current) return
      setConfigured(response.notifications.configured)
      setPublicKey(response.notifications.publicKey)
      setSubscribedToMatch(response.notifications.subscribedToMatch)
      setDeviceCount(response.notifications.deviceCount)
    } catch (caught) {
      if (version === requestVersion.current) {
        setLoadError(caught instanceof Error ? caught.message : 'Unable to load notification settings.')
      }
    } finally {
      if (version === requestVersion.current) setIsLoading(false)
    }
  }, [isAuthenticated, matchId])

  useEffect(() => {
    const request = window.setTimeout(() => {
      if (isAuthenticated) void refreshStatus()
    }, 0)
    return () => {
      window.clearTimeout(request)
      requestVersion.current += 1
    }
  }, [isAuthenticated, refreshStatus])

  async function handleEnable() {
    if (!isAuthenticated || isUpdating || updateLock.current || support === 'unsupported') return
    setFeedback(null)

    if (!configured || !publicKey) {
      setFeedback({
        tone: 'warning',
        text: 'Push notifications are not configured on the server yet.',
      })
      return
    }

    setIsUpdating(true)
    updateLock.current = true
    try {
      const currentPerm =
        window.Notification.permission === 'granted'
          ? 'granted'
          : await window.Notification.requestPermission()
      setPermission(currentPerm)

      if (currentPerm !== 'granted') {
        setFeedback({
          tone: 'warning',
          text:
            currentPerm === 'denied'
              ? 'Notifications are blocked in your browser settings. Allow notifications for this site to enable alerts.'
              : 'Notification permission was dismissed.',
        })
        return
      }

      const registration = await navigator.serviceWorker.ready
      let subscription = await registration.pushManager.getSubscription()
      if (!subscription) {
        const applicationServerKey = urlBase64ToUint8Array(publicKey)
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKey as BufferSource,
        })
      }

      await subscribePushNotification({
        subscription: subscription.toJSON(),
        matchId,
      })

      await refreshStatus()
      setFeedback({
        tone: 'success',
        text: `Match alerts enabled for ${matchId} (wickets, innings breaks, and results).`,
      })
    } catch (caught) {
      setFeedback({
        tone: 'error',
        text:
          caught instanceof Error
            ? caught.message
            : 'Could not enable push notifications.',
      })
    } finally {
      updateLock.current = false
      setIsUpdating(false)
    }
  }

  async function handleDisable() {
    if (!isAuthenticated || isUpdating || updateLock.current) return
    setFeedback(null)
    setIsUpdating(true)
    updateLock.current = true
    try {
      let endpoint: string | undefined
      if (support === 'supported') {
        const registration = await navigator.serviceWorker.ready
        const existing = await registration.pushManager.getSubscription()
        endpoint = existing?.endpoint
      }

      await unsubscribePushNotification({ endpoint, matchId })
      await refreshStatus()
      setFeedback({
        tone: 'success',
        text: `Match alerts disabled for ${matchId}.`,
      })
    } catch (caught) {
      setFeedback({
        tone: 'error',
        text:
          caught instanceof Error
            ? caught.message
            : 'Could not disable push notifications.',
      })
    } finally {
      updateLock.current = false
      setIsUpdating(false)
    }
  }

  const permissionLabel =
    support === 'unsupported'
      ? 'Unsupported'
      : permission === 'granted'
        ? 'Allowed'
        : permission === 'denied'
          ? 'Blocked'
          : 'Not requested'

  return (
    <section
      aria-label="Match push notification settings"
      className="section-card community-card"
    >
      <div className="section-header">
        <h2>Match Alerts</h2>
        <span className="section-meta">
          Permission: {permissionLabel}
          {isAuthenticated && deviceCount > 0
            ? ` · ${deviceCount} device${deviceCount === 1 ? '' : 's'}`
            : ''}
        </span>
      </div>

      <p className="ask-empty-title" style={{ marginBottom: 12 }}>
        Get instant alerts for wickets, match start, innings completion, and
        final results—even when Krikbuzz is in the background. Permission is
        only requested when you click Enable.
      </p>

      {!isAuthenticated ? (
        <p className="community-feedback">
          <Link className="community-inline-link" to="/login">
            Sign in
          </Link>{' '}
          to manage push notification alerts for this match.
        </p>
      ) : support === 'unsupported' ? (
        <p className="community-feedback community-feedback-warning" role="status">
          This browser does not support Web Push notifications.
        </p>
      ) : permission === 'denied' ? (
        <p className="community-feedback community-feedback-warning" role="status">
          Browser notification permission is blocked. Enable notifications in
          your browser site settings to receive wicket and result alerts.
        </p>
      ) : (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 10,
          }}
        >
          {subscribedToMatch ? (
            <button
              className="match-refresh-btn"
              disabled={isUpdating || isLoading}
              onClick={() => void handleDisable()}
              type="button"
            >
              {isUpdating ? 'Updating...' : 'Disable Match Alerts'}
            </button>
          ) : (
            <button
              className="chat-send-btn"
              disabled={isUpdating || isLoading || configured === false}
              onClick={() => void handleEnable()}
              type="button"
            >
              {isUpdating ? 'Enabling...' : 'Enable Match Alerts'}
            </button>
          )}
          <span className="section-meta">
            {configured === false
              ? 'Server VAPID keys not configured'
              : subscribedToMatch
                ? 'Subscribed for this match'
                : 'Not subscribed'}
          </span>
        </div>
      )}

      {isAuthenticated && isLoading && (
        <p className="empty-inline" role="status">Loading notification settings…</p>
      )}

      {loadError && (
        <div className="inline-error-banner" role="alert">
          <span>Could not load notification settings: {loadError}</span>
          <button className="match-refresh-btn" disabled={isLoading} onClick={() => void refreshStatus()} type="button">
            {isLoading ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}

      {feedback && (
        <p
          className={`community-feedback ${
            feedback.tone === 'error'
              ? 'community-feedback-error'
              : feedback.tone === 'warning'
                ? 'community-feedback-warning'
                : ''
          }`}
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          style={{ marginTop: 10 }}
        >
          {feedback.text}
        </p>
      )}
    </section>
  )
}
