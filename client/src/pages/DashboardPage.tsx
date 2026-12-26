import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import { createAndStartFreshMatch, fetchMatches } from '../lib/matchesApi'
import type { MatchDetails } from '../types/match'

export function DashboardPage() {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const [error, setError] = useState('')
  const [isLoggingOut, setIsLoggingOut] = useState(false)

  const [matches, setMatches] = useState<MatchDetails[]>([])
  const [isLoadingMatches, setIsLoadingMatches] = useState(true)
  const [matchesError, setMatchesError] = useState('')
  const [isCreatingMatch, setIsCreatingMatch] = useState(false)
  const [createError, setCreateError] = useState('')
  const [createSuccess, setCreateSuccess] = useState('')
  const creatingRef = useRef(false)

  const loadMatches = useCallback(async () => {
    setIsLoadingMatches(true)
    setMatchesError('')
    try {
      const response = await fetchMatches()
      setMatches(response.matches)
    } catch (caught) {
      setMatchesError(
        caught instanceof Error
          ? caught.message
          : 'Could not load matches right now.',
      )
    } finally {
      setIsLoadingMatches(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    void fetchMatches()
      .then((response) => {
        if (active) setMatches(response.matches)
      })
      .catch((caught: unknown) => {
        if (active) {
          setMatchesError(
            caught instanceof Error
              ? caught.message
              : 'Could not load matches right now.',
          )
        }
      })
      .finally(() => {
        if (active) setIsLoadingMatches(false)
      })
    return () => {
      active = false
    }
  }, [])

  const sortedMatches = useMemo(() => {
    return [...matches].sort((a, b) => {
      const rank = (m: MatchDetails) =>
        m.status === 'live' ? 0 : m.status === 'upcoming' ? 1 : 2
      const diff = rank(a) - rank(b)
      if (diff !== 0) return diff
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    })
  }, [matches])

  const primaryMatch = sortedMatches[0] || null

  async function handleLogout() {
    setError('')
    setIsLoggingOut(true)
    try {
      await logout()
    } catch {
      setError('Could not reach the server. Your local session was cleared.')
    } finally {
      setIsLoggingOut(false)
      navigate('/login', { replace: true })
    }
  }

  async function handleCreateFreshMatch() {
    if (creatingRef.current || isCreatingMatch || user?.role !== 'admin') {
      return
    }
    creatingRef.current = true
    setCreateError('')
    setCreateSuccess('')
    setIsCreatingMatch(true)
    try {
      const result = await createAndStartFreshMatch({
        title: 'India vs Australia',
        venue: 'Melbourne Cricket Ground',
        maxOvers: 20,
        startSimulator: true,
      })
      setMatches(result.refreshedMatches)
      setCreateSuccess(
        `Match "${result.matchId}" created and live simulator started.`,
      )
      navigate(`/matches/${encodeURIComponent(result.matchId)}`)
    } catch (caught) {
      setCreateError(
        caught instanceof Error
          ? caught.message
          : 'Could not create and start a fresh match.',
      )
    } finally {
      creatingRef.current = false
      setIsCreatingMatch(false)
    }
  }

  return (
    <main className="dashboard-shell">
      <header className="dashboard-header">
        <Link aria-label="Krikbuzz Live" className="brand" to="/">
          <span className="brand-mark">K</span>
          <span>
            <strong>KRIKBUZZ</strong>
            <small>LIVE</small>
          </span>
        </Link>
        <button
          className="logout-button"
          disabled={isLoggingOut}
          onClick={() => void handleLogout()}
          type="button"
        >
          {isLoggingOut ? 'Signing out...' : 'Sign out'}
        </button>
        {user?.role === 'admin' && (
          <Link className="dashboard-cta-link" to="/admin">Admin dashboard</Link>
        )}
      </header>

      <section className="dashboard-content">
        <p className="eyebrow">
          {user?.role === 'admin' ? 'ADMIN CONTROL CENTRE' : "YOU'RE IN THE GAME"}
        </p>
        <h1>Welcome, {user?.name}.</h1>
        <p className="dashboard-email">{user?.email}</p>
        {error && (
          <p className="form-message form-message-error" role="alert">
            {error}
          </p>
        )}

        <div className="welcome-card">
          <span className="live-tag">
            <span aria-hidden="true" className="live-dot" />
            KRIKBUZZ LIVE
          </span>
          <h2>Your cricket community starts here.</h2>
          <p>
            Follow ball-by-ball updates, chat with fans, predict the next over,
            and ask the AI assistant about verified match statistics.
          </p>
          <div className="dashboard-cta-row">
            {primaryMatch && (
              <Link
                className="dashboard-cta-link"
                to={`/matches/${encodeURIComponent(primaryMatch.matchId)}`}
              >
                {primaryMatch.status === 'live'
                  ? 'Open Live Match Centre →'
                  : 'View Match Archive →'}
              </Link>
            )}
            {user?.role === 'admin' && (
              <button
                className="dashboard-admin-btn"
                disabled={isCreatingMatch}
                onClick={() => void handleCreateFreshMatch()}
                type="button"
              >
                {isCreatingMatch
                  ? 'Creating & starting...'
                  : '+ Create Fresh T20 Match'}
              </button>
            )}
          </div>
          {createSuccess && (
            <p className="form-message form-message-success" role="status">
              {createSuccess}
            </p>
          )}
          {createError && (
            <p className="form-message form-message-error" role="alert">
              {createError}
            </p>
          )}
        </div>

        <section aria-label="Available matches" className="dashboard-matches">
          <div className="dashboard-matches-header">
            <h2>Matches</h2>
            <button
              className="logout-button"
              disabled={isLoadingMatches}
              onClick={() => void loadMatches()}
              type="button"
            >
              {isLoadingMatches ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>

          {isLoadingMatches ? (
            <p className="dashboard-state-note" role="status">
              Loading matches...
            </p>
          ) : matchesError ? (
            <div className="form-message form-message-error" role="alert">
              {matchesError}
            </div>
          ) : sortedMatches.length === 0 ? (
            <p className="dashboard-state-note">
              No matches available yet.
            </p>
          ) : (
            <div className="dashboard-match-grid">
              {sortedMatches.map((m) => (
                <Link
                  className="dashboard-match-card"
                  key={m.matchId}
                  to={`/matches/${encodeURIComponent(m.matchId)}`}
                >
                  <div className="dashboard-match-top">
                    <span
                      className={`dashboard-match-badge ${
                        m.status === 'live'
                          ? 'badge-live'
                          : 'badge-completed'
                      }`}
                    >
                      {m.status === 'live' ? 'LIVE' : m.status.toUpperCase()}
                    </span>
                    <span className="dashboard-match-id">{m.matchId}</span>
                  </div>
                  <h3>{m.title}</h3>
                  <p className="dashboard-match-score">
                    {m.battingTeam}: <strong>{m.score}/{m.wickets}</strong> ({m.currentOver} ov)
                    {' · '}Inn {m.currentInnings}
                  </p>
                  <p className="dashboard-match-meta">
                    {m.status === 'completed' && m.result
                      ? m.result
                      : `CRR ${m.currentRunRate.toFixed(2)} · ${m.venue}`}
                  </p>
                </Link>
              ))}
            </div>
          )}
        </section>
      </section>
    </main>
  )
}
