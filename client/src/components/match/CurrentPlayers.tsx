import type { MatchDetails } from '../../types/match'

interface CurrentPlayersProps {
  match: MatchDetails
}

export function CurrentPlayers({ match }: CurrentPlayersProps) {
  return (
    <section aria-label="Current players and match status" className="match-grid-cards">
      <article className="info-card">
        <p className="info-card-label">On Strike</p>
        <p className="info-card-primary">{match.currentBatsman}</p>
        <p className="info-card-secondary">
          Batting for {match.battingTeam}
          {match.nonStriker ? ` · Non-striker: ${match.nonStriker}` : ''}
        </p>
      </article>

      <article className="info-card">
        <p className="info-card-label">Current Bowler</p>
        <p className="info-card-primary">{match.currentBowler}</p>
        <p className="info-card-secondary">Bowling for {match.bowlingTeam}</p>
      </article>

      <article className="info-card">
        <p className="info-card-label">Innings Progress</p>
        <p className="info-card-primary">
          Over {match.currentOver} &middot; {match.wickets} wkts
        </p>
        <p className="info-card-secondary">
          {match.totalDeliveries} total deliveries ({match.legalBalls} legal)
        </p>
      </article>
    </section>
  )
}
