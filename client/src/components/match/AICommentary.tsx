import type {
  AIProviderStatus,
  BallRecord,
  CommentaryRecord,
  CommentaryStats,
} from '../../types/match'
import { getAIStatusLabel } from '../../lib/aiApi'
import { resolveCommentaryDisplay } from '../../lib/commentaryPresentation'

interface AICommentaryProps {
  commentary: CommentaryRecord[]
  commentaryStats?: CommentaryStats | null
  balls: BallRecord[]
  isLoading: boolean
  error: string | null
  matchStatus: 'upcoming' | 'live' | 'completed'
  aiStatus?: AIProviderStatus | null
  onRetry: () => void
}

const MAX_DISPLAY_ITEMS = 25

/**
 * Displays AI-generated ball-by-ball commentary ordered newest-first.
 * Never fabricates placeholder text as AI output; shows clear pending or
 * unavailable states when commentary has not yet been generated or failed.
 */
export function AICommentary({
  commentary,
  commentaryStats,
  balls,
  isLoading,
  error,
  matchStatus,
  aiStatus,
  onRetry,
}: AICommentaryProps) {
  const bySeq = new Map<number, CommentaryRecord>()
  for (const item of commentary) {
    bySeq.set(item.seq, item)
  }

  // Merge recent live balls with stored commentary records so newly arrived live
  // balls show an honest "Generating..." pending state until Gemini finishes.
  const ballBySeq = new Map<number, BallRecord>()
  for (const b of balls) {
    ballBySeq.set(b.seq, b)
  }

  const latestBallSeq = balls.length > 0 ? balls[balls.length - 1].seq : 0
  const recentBallSeqs =
    matchStatus === 'live'
      ? balls
          .slice(-3)
          .map((b) => b.seq)
          .filter((seq) => !bySeq.has(seq) && seq >= latestBallSeq - 2)
      : []

  const combinedSeqs = Array.from(
    new Set([...Array.from(bySeq.keys()), ...recentBallSeqs]),
  )
    .sort((a, b) => b - a)
    .slice(0, MAX_DISPLAY_ITEMS)

  const localCompleted = commentary.filter(
    (c) => c.status === 'completed' && !c.isFallback,
  ).length
  const totalGenerated = Math.max(
    commentaryStats?.completedCount ?? 0,
    localCompleted,
  )
  const primaryCount = commentaryStats?.primaryCount ?? 0
  const fallbackCount = commentaryStats?.fallbackCount ?? 0
  const countSummary =
    fallbackCount > 0
      ? `${totalGenerated} AI generated (Primary ${primaryCount} · Fallback ${fallbackCount})`
      : `${totalGenerated} generated`

  return (
    <section
      aria-label="AI ball-by-ball commentary"
      className="section-card community-card"
    >
      <div className="section-header">
        <h2>AI Commentary</h2>
        <span className="section-meta">
          {aiStatus
            ? `${getAIStatusLabel(aiStatus)} · `
            : ''}
          {countSummary}
        </span>
      </div>

      {aiStatus && aiStatus.available && aiStatus.activeCredential === 'Commentary Fallback' && matchStatus === 'live' && (
        <p className="empty-inline" role="status">
          Primary quota limited &mdash; Commentary Fallback is active.
        </p>
      )}

      {aiStatus && !aiStatus.available && matchStatus === 'live' && (
        <p className="empty-inline" role="status">
          {aiStatus.message || 'Local AI service is unavailable.'} Live scores and ball feed continue normally.
        </p>
      )}

      {isLoading ? (
        <p className="empty-inline" role="status">
          Loading AI commentary...
        </p>
      ) : error ? (
        <div className="inline-error-banner" role="alert">
          <span>Could not load commentary: {error}</span>
          <button
            className="match-refresh-btn"
            onClick={onRetry}
            type="button"
          >
            Retry
          </button>
        </div>
      ) : combinedSeqs.length === 0 ? (
        <p className="empty-inline">
          {matchStatus === 'completed'
            ? 'No AI commentary was recorded for this completed match.'
            : 'Waiting for the next delivery to generate AI commentary.'}
        </p>
      ) : (
        <ol className="ai-commentary-list">
          {combinedSeqs.map((seq) => {
            const entry = bySeq.get(seq)
            const ball = ballBySeq.get(seq)
            const display = resolveCommentaryDisplay(entry)
            const overLabel = entry
              ? `${entry.over}.${entry.ball}`
              : ball
                ? `${ball.over}.${ball.ball}`
                : `#${seq}`

            return (
              <li className="ai-commentary-item" key={seq}>
                <div className="ai-commentary-meta">
                  <span className="commentary-over">{overLabel}</span>
                  <span className="commentary-seq">#{seq}</span>
                </div>
                <div className="ai-commentary-body">
                  {display.kind === 'ai' ? (
                    <p className="ai-commentary-text">
                      {display.text}
                      {display.credentialLabel === 'Commentary Fallback' ? (
                        <span className="section-meta"> (Fallback AI)</span>
                      ) : null}
                    </p>
                  ) : display.kind === 'fallback' ? (
                    <p className="ai-commentary-muted">
                      {display.text}
                    </p>
                  ) : display.kind === 'unavailable' && entry?.status === 'failed' ? (
                    <p className="ai-commentary-muted">
                      AI commentary is temporarily unavailable for this ball.
                    </p>
                  ) : (display.kind === 'pending' || !entry) && matchStatus === 'live' &&
                    seq >= latestBallSeq - 2 &&
                    (!aiStatus || aiStatus.available) ? (
                    <p className="ai-commentary-pending" role="status">
                      {entry ? 'Generating AI commentary...' : 'Waiting for the commentary record...'}
                    </p>
                  ) : (
                    <p className="ai-commentary-muted">
                      AI commentary was not completed for this ball.
                    </p>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}
