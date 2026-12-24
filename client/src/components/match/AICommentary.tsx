import type { BallRecord, CommentaryRecord } from '../../types/match'

interface AICommentaryProps {
  commentary: CommentaryRecord[]
  balls: BallRecord[]
  isLoading: boolean
  error: string | null
  matchStatus: 'upcoming' | 'live' | 'completed'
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
  balls,
  isLoading,
  error,
  matchStatus,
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

  return (
    <section
      aria-label="AI ball-by-ball commentary"
      className="section-card community-card"
    >
      <div className="section-header">
        <h2>AI Commentary</h2>
        <span className="section-meta">
          {commentary.filter((c) => c.status === 'completed').length} generated
        </span>
      </div>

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
                  {entry?.status === 'completed' && entry.text ? (
                    <p className="ai-commentary-text">{entry.text}</p>
                  ) : entry?.status === 'failed' ? (
                    <p className="ai-commentary-muted">
                      AI commentary is temporarily unavailable for this ball.
                    </p>
                  ) : (
                    <p className="ai-commentary-pending" role="status">
                      Generating AI commentary...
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
