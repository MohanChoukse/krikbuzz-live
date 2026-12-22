import { getBallChipLabel, getBallToneClass } from '../../lib/matchesApi'
import type { BallRecord } from '../../types/match'

interface BallCommentaryProps {
  balls: BallRecord[]
}

export function BallCommentary({ balls }: BallCommentaryProps) {
  const ordered = [...balls].reverse()

  return (
    <section aria-label="Ball by ball history" className="section-card">
      <div className="section-header">
        <h2>Ball-by-Ball History</h2>
        <span className="section-meta">
          {ordered.length} {ordered.length === 1 ? 'delivery' : 'deliveries'} loaded
        </span>
      </div>

      {ordered.length === 0 ? (
        <p className="empty-inline">
          No ball history recorded yet for this match.
        </p>
      ) : (
        <ol className="commentary-list">
          {ordered.map((ball) => (
            <li className="commentary-row" key={ball.seq}>
              <div>
                <span className="commentary-over">
                  {ball.over}.{ball.ball}
                </span>
                <span className="commentary-seq">#{ball.seq}</span>
              </div>

              <span
                aria-hidden="true"
                className={`ball-chip commentary-chip ${getBallToneClass(ball)}`}
              >
                {getBallChipLabel(ball)}
              </span>

              <div className="commentary-body">
                <p className="commentary-summary">{ball.summary}</p>
                <p className="commentary-players">
                  {ball.bowler} to {ball.batter} &middot; Innings {ball.innings}
                  {!ball.legalDelivery ? ' · Illegal delivery' : ''}
                </p>
              </div>

              <div className="commentary-runs">
                +{ball.totalRuns} {ball.totalRuns === 1 ? 'run' : 'runs'}
                <small>
                  Bat {ball.runs} / Ext {ball.extras}
                </small>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
