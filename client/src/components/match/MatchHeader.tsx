import { Link } from 'react-router-dom'
import type { ConnectionStatus, MatchDetails } from '../../types/match'

interface MatchHeaderProps {
  match: MatchDetails | null
  connectionStatus: ConnectionStatus
  reconnectAttempt: number
  isAuthenticated: boolean
  isRefreshing: boolean
  onRefresh: () => void
}

function getConnectionBadgeMeta(
  status: ConnectionStatus,
  reconnectAttempt: number,
): { label: string; modifier: string; showPulse: boolean } {
  switch (status) {
    case 'connected':
      return {
        label: 'LIVE · Connected',
        modifier: 'match-status-pill-live',
        showPulse: true,
      }
    case 'reconnecting':
      return {
        label:
          reconnectAttempt > 0
            ? `Reconnecting... (${reconnectAttempt})`
            : 'Reconnecting...',
        modifier: 'match-status-pill-reconnecting',
        showPulse: false,
      }
    case 'connecting':
      return {
        label: 'Connecting...',
        modifier: 'match-status-pill-muted',
        showPulse: false,
      }
    case 'error':
      return {
        label: 'Connection error',
        modifier: 'match-status-pill-error',
        showPulse: false,
      }
    default:
      return {
        label: 'Disconnected',
        modifier: 'match-status-pill-muted',
        showPulse: false,
      }
  }
}

export function MatchHeader({
  match,
  connectionStatus,
  reconnectAttempt,
  isAuthenticated,
  isRefreshing,
  onRefresh,
}: MatchHeaderProps) {
  const isCompleted = match?.status === 'completed'
  const badge = isCompleted
    ? {
        label: 'Match Completed',
        modifier: 'match-status-pill-muted',
        showPulse: false,
      }
    : getConnectionBadgeMeta(connectionStatus, reconnectAttempt)

  return (
    <header className="match-topbar">
      <div className="match-topbar-left">
        <Link aria-label="Krikbuzz Live home" className="brand" to="/">
          <span className="brand-mark">K</span>
          <span>
            <strong>KRIKBUZZ</strong>
            <small>LIVE</small>
          </span>
        </Link>
        {match && (
          <span
            aria-label={`Connection status: ${badge.label}`}
            className={`match-status-pill match-topbar-status ${badge.modifier}`}
            role="status"
          >
            <span
              aria-hidden="true"
              className={`match-status-dot${badge.showPulse ? ' match-status-dot-pulse' : ''}`}
            />
            {badge.label}
          </span>
        )}
      </div>

      <nav
        aria-label="Match centre navigation"
        className="match-topbar-actions"
      >
        <button
          aria-label="Refresh match data"
          className="match-refresh-btn"
          disabled={isRefreshing}
          onClick={onRefresh}
          type="button"
        >
          {isRefreshing ? 'Refreshing...' : 'Refresh'}
        </button>
        <Link
          className="match-nav-link"
          to={isAuthenticated ? '/dashboard' : '/login'}
        >
          {isAuthenticated ? 'Dashboard' : 'Sign in'}
        </Link>
      </nav>
    </header>
  )
}
