import type { MatchDetails } from '../../types/match'

interface LiveScoreboardProps {
  match: MatchDetails
}

export function LiveScoreboard({ match }: LiveScoreboardProps) {
  const battingTeamInfo =
    match.teams.home.name === match.battingTeam
      ? match.teams.home
      : match.teams.away

  const extrasParts: string[] = []
  if (match.extras.wides > 0) extrasParts.push(`Wd ${match.extras.wides}`)
  if (match.extras.noBalls > 0) extrasParts.push(`Nb ${match.extras.noBalls}`)
  if (match.extras.byes > 0) extrasParts.push(`B ${match.extras.byes}`)
  if (match.extras.legByes > 0) extrasParts.push(`Lb ${match.extras.legByes}`)

  return (
    <section aria-label="Live scoreboard" className="scoreboard-card">
      <div className="scoreboard-top">
        <div className="scoreboard-team-label">
          <span className="team-code-badge">{battingTeamInfo.shortName}</span>
          <span className="scoreboard-batting-name">{match.battingTeam}</span>
        </div>
        <span className="scoreboard-innings-tag">
          {match.status === 'completed'
            ? 'Match Completed'
            : `${
                match.continuousCycles || (match.cycleNumber ?? 1) > 1
                  ? `Cycle ${match.cycleNumber ?? 1} · `
                  : ''
              }Innings ${match.currentInnings} · vs ${match.bowlingTeam}`}
          {match.currentInnings === 2 && match.target
            ? ` · Target ${match.target}`
            : ''}
        </span>
      </div>

      {match.status === 'completed' && match.result ? (
        <p className="scoreboard-result-banner" role="status">
          {match.result}
        </p>
      ) : match.lastCompletedCycleResult ? (
        <p className="scoreboard-result-banner" role="status">
          Previous &mdash; {match.lastCompletedCycleResult}
        </p>
      ) : null}

      <div className="scoreboard-main-row">
        <div
          aria-label={`${match.battingTeam} ${match.score} for ${match.wickets} in ${match.currentOver} overs`}
          className="scoreboard-score"
          role="group"
        >
          <span className="score-figures">
            {match.score}/{match.wickets}
          </span>
          <span className="score-overs">({match.currentOver} ov)</span>
        </div>

        <div className="scoreboard-metrics">
          <div className="metric-item">
            <span className="metric-label">Run Rate</span>
            <span className="metric-value">
              {match.currentRunRate.toFixed(2)}
            </span>
          </div>
          <div className="metric-item">
            <span className="metric-label">Legal Balls</span>
            <span className="metric-value">{match.legalBalls}</span>
          </div>
          <div className="metric-item">
            <span className="metric-label">Extras</span>
            <span className="metric-value">{match.extras.total}</span>
          </div>
        </div>
      </div>

      <div className="scoreboard-extras-bar">
        <span>
          Bat runs: <strong>{match.batRuns}</strong> &middot; Extras:{' '}
          <strong>{match.extras.total}</strong>
          {extrasParts.length > 0 ? ` (${extrasParts.join(', ')})` : ''}
        </span>
        <span>
          Last sequence: <strong>#{match.lastSeq}</strong>
        </span>
      </div>
    </section>
  )
}
