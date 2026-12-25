import type { LeaderboardEntry } from '../../types/match'

interface LeaderboardCardProps {
  entries: LeaderboardEntry[]
  isLoading: boolean
  error: string | null
  currentUserId?: string
  cycleNumber?: number
  scope?: 'current' | 'all'
  showCycleToggle?: boolean
  onScopeChange?: (scope: 'current' | 'all') => void
  onRetry: () => void
}

export function LeaderboardCard({
  entries,
  isLoading,
  error,
  currentUserId,
  cycleNumber,
  scope = 'all',
  showCycleToggle = false,
  onScopeChange,
  onRetry,
}: LeaderboardCardProps) {
  return (
    <section
      aria-label="Prediction leaderboard"
      className="section-card community-card"
    >
      <div className="section-header">
        <div>
          <h2>Leaderboard</h2>
          <span className="section-meta">
            {showCycleToggle && scope === 'current' && cycleNumber
              ? `Cycle ${cycleNumber} · `
              : showCycleToggle && scope === 'all'
                ? 'All cycles · '
                : ''}
            {entries.length} {entries.length === 1 ? 'player' : 'players'}
          </span>
        </div>
        {showCycleToggle && onScopeChange && (
          <div
            aria-label="Leaderboard scope"
            role="group"
            style={{ display: 'flex', gap: 6 }}
          >
            <button
              aria-pressed={scope === 'current'}
              className="match-refresh-btn"
              onClick={() => onScopeChange('current')}
              style={
                scope === 'current'
                  ? { fontWeight: 700, borderColor: 'currentColor' }
                  : { opacity: 0.72 }
              }
              type="button"
            >
              Cycle {cycleNumber ?? 1}
            </button>
            <button
              aria-pressed={scope === 'all'}
              className="match-refresh-btn"
              onClick={() => onScopeChange('all')}
              style={
                scope === 'all'
                  ? { fontWeight: 700, borderColor: 'currentColor' }
                  : { opacity: 0.72 }
              }
              type="button"
            >
              All
            </button>
          </div>
        )}
      </div>

      {isLoading && entries.length === 0 && !error ? (
        <p className="empty-inline" role="status">
          Loading leaderboard...
        </p>
      ) : error ? (
        <div className="inline-error-banner" role="alert">
          <span>Could not load leaderboard: {error}</span>
          <button
            className="match-refresh-btn"
            onClick={onRetry}
            type="button"
          >
            Retry
          </button>
        </div>
      ) : entries.length === 0 ? (
        <p className="empty-inline">
          No predictions scored yet
          {showCycleToggle && scope === 'current' && cycleNumber
            ? ` in Cycle ${cycleNumber}`
            : ''}
          . Predict the next over to appear on the board!
        </p>
      ) : (
        <div className="leaderboard-table-wrap">
          <table className="leaderboard-table">
            <thead>
              <tr>
                <th scope="col">Rank</th>
                <th scope="col">Fan</th>
                <th className="num-col" scope="col">
                  Pts
                </th>
                <th className="num-col" scope="col">
                  Exact
                </th>
                <th className="num-col" scope="col">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const isMe = currentUserId && entry.userId === currentUserId
                return (
                  <tr
                    className={isMe ? 'leaderboard-row-me' : undefined}
                    key={entry.userId}
                  >
                    <td className="rank-col">#{entry.rank}</td>
                    <td className="user-col">
                      {entry.username}
                      {isMe ? ' (You)' : ''}
                    </td>
                    <td className="num-col points-col">{entry.totalPoints}</td>
                    <td className="num-col">{entry.correctPredictions}</td>
                    <td className="num-col">{entry.totalPredictions}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
