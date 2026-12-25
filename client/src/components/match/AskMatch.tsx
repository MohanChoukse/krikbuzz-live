import { useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { askMatchQuestion, getAIStatusLabel } from '../../lib/aiApi'
import { ApiError } from '../../lib/api'
import type { AIProviderStatus } from '../../types/match'

const MAX_QUESTION_LENGTH = 300
const EXAMPLE_QUESTIONS = [
  'What is the current run rate?',
  'Who is the top scorer?',
  'How many boundaries have been hit?',
  'What happened on the last ball?',
]

interface QAPair {
  id: string
  question: string
  answer: string
}

interface AskMatchProps {
  matchId: string
  isAuthenticated: boolean
  aiStatus?: AIProviderStatus | null
}

export function AskMatch({ matchId, isAuthenticated, aiStatus }: AskMatchProps) {
  const [question, setQuestion] = useState('')
  const [lastFailedQuestion, setLastFailedQuestion] = useState<string | null>(
    null,
  )
  const [history, setHistory] = useState<QAPair[]>([])
  const [isAsking, setIsAsking] = useState(false)
  const [error, setError] = useState<{
    tone: 'warning' | 'error'
    text: string
  } | null>(null)

  async function submitQuestion(rawQuestion: string) {
    if (!isAuthenticated || isAsking) {
      return
    }
    const cleaned = rawQuestion.trim()
    if (!cleaned) {
      setError({ tone: 'error', text: 'Enter a question about this match.' })
      return
    }
    if (cleaned.length > MAX_QUESTION_LENGTH) {
      setError({
        tone: 'error',
        text: `Question cannot exceed ${MAX_QUESTION_LENGTH} characters.`,
      })
      return
    }

    setIsAsking(true)
    setError(null)
    setQuestion(cleaned)
    try {
      const response = await askMatchQuestion(matchId, cleaned)
      setHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${prev.length}`,
          question: cleaned,
          answer: response.answer,
        },
      ])
      setQuestion('')
      setLastFailedQuestion(null)
    } catch (caught) {
      setLastFailedQuestion(cleaned)
      const isTemporary =
        caught instanceof ApiError &&
        (caught.status === 429 || caught.status === 503)
      setError({
        tone: isTemporary ? 'warning' : 'error',
        text:
          caught instanceof Error
            ? caught.message
            : 'The match assistant is temporarily unavailable. Please try again shortly.',
      })
    } finally {
      setIsAsking(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitQuestion(question)
  }

  return (
    <section
      aria-label="Ask the Match AI assistant"
      className="section-card community-card"
    >
      <div className="section-header">
        <h2>Ask the Match</h2>
        <span className="section-meta">
          {aiStatus
            ? aiStatus.available
              ? `${getAIStatusLabel(aiStatus)} · grounded`
              : getAIStatusLabel(aiStatus)
            : 'Grounded in live stats'}
        </span>
      </div>

      {history.length === 0 ? (
        <div className="ask-empty">
          <p className="ask-empty-title">
            Ask a question using verified match data from MongoDB.
          </p>
          <div className="ask-suggestions">
            {EXAMPLE_QUESTIONS.map((sample) => (
              <button
                className="ask-chip-btn"
                disabled={!isAuthenticated || isAsking}
                key={sample}
                onClick={() => {
                  void submitQuestion(sample)
                }}
                type="button"
              >
                {sample}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <ol aria-label="Question and answer history" className="ask-history-list">
          {history.map((item) => (
            <li className="ask-history-item" key={item.id}>
              <p className="ask-question-bubble">
                <span className="ask-role-label">You</span>
                {item.question}
              </p>
              <p className="ask-answer-bubble">
                <span className="ask-role-label">Assistant</span>
                {item.answer}
              </p>
            </li>
          ))}
        </ol>
      )}

      {isAsking && (
        <p className="ask-loading-note" role="status">
          Checking match stats and preparing answer...
        </p>
      )}

      <form className="chat-form" onSubmit={handleSubmit}>
        <label className="sr-only" htmlFor="ask-match-input">
          Ask a question about this match
        </label>
        <div className="chat-input-row">
          <input
            aria-describedby="ask-match-hint"
            className="chat-input"
            disabled={!isAuthenticated || isAsking}
            id="ask-match-input"
            maxLength={MAX_QUESTION_LENGTH}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={
              isAuthenticated
                ? 'Ask about score, run rate, extras, or last ball...'
                : 'Sign in to ask questions about this match'
            }
            type="text"
            value={question}
          />
          <button
            className="chat-send-btn"
            disabled={!isAuthenticated || isAsking || question.trim().length === 0}
            type="submit"
          >
            {isAsking ? 'Asking...' : 'Ask'}
          </button>
        </div>

        <div className="chat-form-footer" id="ask-match-hint">
          {isAuthenticated ? (
            <span>
              Answers only from verified match data &middot; {question.length}/
              {MAX_QUESTION_LENGTH}
            </span>
          ) : (
            <span>
              <Link className="community-inline-link" to="/login">
                Sign in
              </Link>{' '}
              to use Ask the Match.
            </span>
          )}
        </div>

        {error && (
          <div
            className={`community-feedback community-feedback-${error.tone}`}
            role="alert"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>{error.text}</span>
            {lastFailedQuestion && (
              <button
                className="match-refresh-btn"
                disabled={isAsking}
                onClick={() => {
                  void submitQuestion(lastFailedQuestion)
                }}
                type="button"
              >
                Retry
              </button>
            )}
          </div>
        )}
      </form>
    </section>
  )
}
