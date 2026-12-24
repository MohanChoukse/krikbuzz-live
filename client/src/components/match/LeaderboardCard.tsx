import type { LeaderboardEntry } from '../../types/match'

interface LeaderboardCardProps {
  entries: LeaderboardEntry[]
  isLoading: boolean
  error: string | null
  currentUserId?: string
  onRetry: () => void
}

export function LeaderboardCard({
  entries,
  isLoading,
  error,
  currentUserId,
  onRetry,
}: LeaderboardCardProps) {
  return (
    <section
      aria-label="Prediction leaderboard"
      className="section-card community-card"
    >
      <div className="section-header">
        <h2>Leaderboard</h2>
        <span className="section-meta">
          {entries.length} {entries.length === 1 ? 'player' : 'players'}
        </span>
      </div>

      {isLoading ? (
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
          No predictions scored yet. Predict the next over to appear on the
          board!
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
