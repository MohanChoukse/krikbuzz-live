import type { BallWebSocketEvent } from '../types/match'

export function getLiveBallAnnouncement(event: BallWebSocketEvent): string {
  if (!event.wicket && event.totalRuns < 4) return ''

  const snapshot = event.matchSnapshot
  const eventLabel = event.wicket
    ? `Wicket, ${event.wicketType?.replaceAll('-', ' ') || 'batter out'}.`
    : event.totalRuns === 6
      ? 'Six runs.'
      : event.totalRuns === 4
        ? 'Four runs.'
        : `${event.totalRuns} runs.`

  if (!snapshot) return `${eventLabel} ${event.over}.${event.ball} overs.`
  return `${eventLabel} ${snapshot.battingTeam} ${snapshot.score} for ${snapshot.wickets} after ${snapshot.currentOver} overs.`
}
