import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'

export function DashboardPage() {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const [error, setError] = useState('')
  const [isLoggingOut, setIsLoggingOut] = useState(false)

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
          onClick={handleLogout}
          type="button"
        >
          {isLoggingOut ? 'Signing out...' : 'Sign out'}
        </button>
      </header>

      <section className="dashboard-content">
        <p className="eyebrow">YOU'RE IN THE GAME</p>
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
            KRikBUZZ LIVE
          </span>
          <h2>Your cricket community starts here.</h2>
          <p>
            Your account is ready. Sign in securely and stay connected to every
            moment.
          </p>
          <Link className="dashboard-cta-link" to="/matches/demo">
            Open Live Match Centre &rarr;
          </Link>
        </div>
      </section>
    </main>
  )
}
