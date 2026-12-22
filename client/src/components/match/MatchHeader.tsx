import { Link } from 'react-router-dom'
import type { MatchDetails, SimulatorStatus } from '../../types/match'

interface MatchHeaderProps {
  match: MatchDetails | null
  simulator: SimulatorStatus | null
  isAuthenticated: boolean
  isRefreshing: boolean
  onRefresh: () => void
}

export function MatchHeader({
  match,
  simulator,
  isAuthenticated,
  isRefreshing,
  onRefresh,
}: MatchHeaderProps) {
  const isLive = match?.status === 'live' && (simulator?.running ?? true)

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
            className={`match-status-pill match-topbar-status${isLive ? '' : ' match-status-pill-muted'}`}
            role="status"
          >
            {isLive && <span aria-hidden="true" className="match-status-dot" />}
            {isLive ? 'Live' : match.status}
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
