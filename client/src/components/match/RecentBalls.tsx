import { getBallChipLabel, getBallToneClass } from '../../lib/matchesApi'
import type { BallRecord } from '../../types/match'

interface RecentBallsProps {
  balls: BallRecord[]
}

const RECENT_COUNT = 12

export function RecentBalls({ balls }: RecentBallsProps) {
  const recent = balls.slice(-RECENT_COUNT)

  return (
    <section aria-label="Recent deliveries" className="section-card">
      <div className="section-header">
        <h2>Recent Balls</h2>
        <span className="section-meta">
          {recent.length > 0
            ? `Last ${recent.length} deliveries`
            : 'Waiting for first ball'}
        </span>
      </div>

      {recent.length === 0 ? (
        <p className="empty-inline">
          No deliveries have been bowled yet. Live updates appear automatically.
        </p>
      ) : (
        <div
          aria-label="Recent ball outcomes"
          className="recent-balls-strip"
          role="list"
        >
          {recent.map((ball) => (
            <span
              aria-label={`Ball ${ball.over}.${ball.ball}, sequence ${ball.seq}: ${ball.summary}`}
              className={`ball-chip ${getBallToneClass(ball)}`}
              key={ball.seq}
              role="listitem"
              title={`#${ball.seq} · ${ball.over}.${ball.ball} · ${ball.summary}`}
            >
              {getBallChipLabel(ball)}
            </span>
          ))}
        </div>
      )}
    </section>
  )
}
