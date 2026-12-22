import { useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'

interface RedirectState {
  from?: {
    pathname?: string
  }
}

export function LoginPage() {
  const { login } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const redirectTo = (location.state as RedirectState | null)?.from?.pathname
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setIsSubmitting(true)

    try {
      await login(email.trim(), password)
      navigate(redirectTo || '/dashboard', { replace: true })
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : 'Unable to sign in. Please try again.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <main className="auth-shell">
      <BrandPanel />
      <section className="auth-content" aria-labelledby="login-title">
        <div className="auth-card">
          <div className="mobile-brand">
            <Brand />
          </div>
          <p className="eyebrow">YOUR MATCHDAY STARTS HERE</p>
          <h1 id="login-title">Welcome Back</h1>
          <p className="form-intro">
            Sign in to follow the game, your way.
          </p>

          <form className="auth-form" onSubmit={handleSubmit}>
            <label htmlFor="login-email">Email Address</label>
            <input
              autoComplete="email"
              id="login-email"
              name="email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@example.com"
              required
              type="email"
              value={email}
            />

            <label htmlFor="login-password">Password</label>
            <div className="password-field">
              <input
                autoComplete="current-password"
                id="login-password"
                name="password"
                onChange={(event) => setPassword(event.target.value)}
                required
                type={showPassword ? 'text' : 'password'}
                value={password}
              />
              <button
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="visibility-toggle"
                onClick={() => setShowPassword((visible) => !visible)}
                type="button"
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>

            {error && (
              <p className="form-message form-message-error" role="alert">
                {error}
              </p>
            )}

            <button
              className="submit-button"
              disabled={isSubmitting}
              type="submit"
            >
              {isSubmitting ? 'Signing in...' : 'Sign in'}
            </button>
          </form>

          <p className="auth-switch">
            New to Krikbuzz Live? <Link to="/signup">Create an account</Link>
          </p>
        </div>
      </section>
    </main>
  )
}

function Brand() {
  return (
    <Link aria-label="Krikbuzz Live home" className="brand" to="/">
      <span className="brand-mark">K</span>
      <span>
        <strong>KRIKBUZZ</strong>
        <small>LIVE</small>
      </span>
    </Link>
  )
}

function BrandPanel() {
  return (
    <aside className="brand-panel">
      <Brand />
      <div className="brand-copy">
        <span className="live-tag">
          <span aria-hidden="true" className="live-dot" />
          EVERY BALL. EVERY MOMENT.
        </span>
        <p className="brand-title">
          The game is
          <br />
          better <span>together.</span>
        </p>
        <p className="brand-description">
          Stay close to the action and be part of a community that lives for
          cricket.
        </p>
      </div>
      <p className="brand-footer">CRICKET, CONNECTED.</p>
    </aside>
  )
}
