import { useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '../../lib/api'
import { getAIStatusLabel } from '../../lib/aiApi'
import { sendChatMessage } from '../../lib/communityApi'
import type { AIProviderStatus, ChatMessageRecord } from '../../types/match'

const MAX_MESSAGE_LENGTH = 500

interface FanChatProps {
  matchId: string
  messages: ChatMessageRecord[]
  isLoading: boolean
  loadError: string | null
  isAuthenticated: boolean
  userRole?: 'fan' | 'admin'
  aiStatus?: AIProviderStatus | null
  onRetry: () => void
  onMessageSent: (message: ChatMessageRecord) => void
}

function formatMessageTime(isoDate: string): string {
  const date = new Date(isoDate)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function FanChat({
  matchId,
  messages,
  isLoading,
  loadError,
  isAuthenticated,
  userRole,
  aiStatus,
  onRetry,
  onMessageSent,
}: FanChatProps) {
  const [draft, setDraft] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [errorTone, setErrorTone] = useState<'error' | 'warning'>('error')
  const submissionLock = useRef(false)

  const isFan = isAuthenticated && userRole === 'fan'
  const trimmedLength = draft.trim().length

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!isFan || isSending || submissionLock.current) {
      return
    }

    const cleaned = draft.trim()
    if (!cleaned) {
      setErrorTone('error')
      setSubmitError('Enter a message before sending.')
      return
    }
    if (cleaned.length > MAX_MESSAGE_LENGTH) {
      setErrorTone('error')
      setSubmitError(`Message cannot exceed ${MAX_MESSAGE_LENGTH} characters.`)
      return
    }

    setIsSending(true)
    submissionLock.current = true
    setSubmitError(null)
    try {
      const response = await sendChatMessage(matchId, cleaned)
      onMessageSent(response.message)
      setDraft('')
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 429) {
        setErrorTone('warning')
        setSubmitError(caught.message)
      } else if (caught instanceof ApiError && caught.status === 422) {
        setErrorTone('warning')
        setSubmitError(`Blocked by moderation: ${caught.message}`)
      } else if (caught instanceof ApiError && caught.status === 503) {
        setErrorTone('warning')
        setSubmitError(
          'Chat moderation is temporarily unavailable. Please wait and try again.',
        )
      } else {
        setErrorTone('error')
        setSubmitError(
          caught instanceof Error
            ? caught.message
            : 'Could not send message. Please try again.',
        )
      }
    } finally {
      submissionLock.current = false
      setIsSending(false)
    }
  }

  return (
    <section aria-label="Fan chat" className="section-card community-card">
      <div className="section-header">
        <h2>Fan Chat</h2>
        <span className="section-meta">
          {messages.length} {messages.length === 1 ? 'message' : 'messages'}
        </span>
      </div>

      {isLoading ? (
        <p className="empty-inline" role="status">
          Loading fan chat...
        </p>
      ) : loadError ? (
        <div className="inline-error-banner" role="alert">
          <span>Could not load chat: {loadError}</span>
          <button
            className="match-refresh-btn"
            onClick={onRetry}
            type="button"
          >
            Retry
          </button>
        </div>
      ) : messages.length === 0 ? (
        <p className="empty-inline">
          No messages yet. Be the first fan to cheer for your team!
        </p>
      ) : (
        <ol aria-label="Recent chat messages" aria-live="polite" aria-relevant="additions" className="chat-message-list" role="log">
          {messages.map((item, idx) => (
            <li
              className="chat-message-row"
              key={item.id || `${item.createdAt}-${idx}`}
            >
              <div className="chat-message-meta">
                <strong>{item.username}</strong>
                <time dateTime={item.createdAt}>
                  {formatMessageTime(item.createdAt)}
                </time>
              </div>
              <p className="chat-message-text">{item.message}</p>
            </li>
          ))}
        </ol>
      )}

      <form aria-busy={isSending} className="chat-form" onSubmit={(e) => void handleSubmit(e)}>
        <label className="sr-only" htmlFor="fan-chat-input">
          Send a chat message
        </label>
        <div className="chat-input-row">
          <input
            aria-describedby="fan-chat-hint"
            className="chat-input"
            disabled={!isFan || isSending}
            id="fan-chat-input"
            maxLength={MAX_MESSAGE_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={
              !isAuthenticated
                ? 'Sign in to join the fan chat'
                : userRole === 'admin'
                  ? 'Admin accounts cannot send fan chat messages'
                  : 'Write a message (max 5 per 10s)...'
            }
            type="text"
            value={draft}
          />
          <button
            className="chat-send-btn"
            disabled={!isFan || isSending || trimmedLength === 0}
            type="submit"
          >
            {isSending ? 'Sending...' : 'Send'}
          </button>
        </div>

        <div className="chat-form-footer" id="fan-chat-hint">
          {!isAuthenticated ? (
            <span>
              <Link className="community-inline-link" to="/login">
                Sign in
              </Link>{' '}
              as a fan to post messages.
            </span>
          ) : userRole === 'admin' ? (
            <span>Chat posting is reserved for fan accounts.</span>
          ) : (
            <span>
              {aiStatus && !aiStatus.available
                ? `AI moderation (${getAIStatusLabel(aiStatus)})`
                : `AI-moderated${aiStatus?.provider ? ` (${aiStatus.provider})` : ''}`}{' '}
              &middot; {draft.length}/{MAX_MESSAGE_LENGTH}
            </span>
          )}
        </div>

        {submitError && (
          <p
            className={`community-feedback ${
              errorTone === 'warning'
                ? 'community-feedback-warning'
                : 'community-feedback-error'
            }`}
            role="alert"
          >
            {submitError}
          </p>
        )}
      </form>
    </section>
  )
}
