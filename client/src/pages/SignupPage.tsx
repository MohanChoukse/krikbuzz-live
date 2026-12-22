import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function SignupPage() {
  const { signup } = useAuth()
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setSuccess('')

    if (!emailPattern.test(email.trim())) {
      setError('Enter a valid email address.')
      return
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters long.')
      return
    }
    if (password !== confirmPassword) {
      setError('Your passwords do not match.')
      return
    }

    setIsSubmitting(true)
    try {
      await signup(name.trim(), email.trim(), password)
      setSuccess('Account created. Taking you to your dashboard...')
      window.setTimeout(() => navigate('/dashboard', { replace: true }), 500)
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : 'Unable to create your account. Please try again.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <main className="auth-shell">
      <aside className="brand-panel">
        <Link aria-label="Krikbuzz Live home" className="brand" to="/">
          <span className="brand-mark">K</span>
          <span>
            <strong>KRIKBUZZ</strong>
            <small>LIVE</small>
          </span>
        </Link>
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
            Join the community, catch every update, and make every match yours.
          </p>
        </div>
        <p className="brand-footer">CRICKET, CONNECTED.</p>
      </aside>

      <section className="auth-content" aria-labelledby="signup-title">
        <div className="auth-card auth-card-signup">
          <div className="mobile-brand">
            <Link aria-label="Krikbuzz Live home" className="brand" to="/">
              <span className="brand-mark">K</span>
              <span>
                <strong>KRIKBUZZ</strong>
                <small>LIVE</small>
              </span>
            </Link>
          </div>
          <p className="eyebrow">JOIN THE COMMUNITY</p>
          <h1 id="signup-title">Create Your Account</h1>
          <p className="form-intro">
            Get closer to the cricket you love.
          </p>

          <form className="auth-form" onSubmit={handleSubmit}>
            <label htmlFor="signup-name">Full Name</label>
            <input
              autoComplete="name"
              id="signup-name"
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
              placeholder="Your name"
              required
              type="text"
              value={name}
            />

            <label htmlFor="signup-email">Email Address</label>
            <input
              autoComplete="email"
              id="signup-email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@example.com"
              required
              type="email"
              value={email}
            />

            <label htmlFor="signup-password">Password</label>
            <div className="password-field">
              <input
                autoComplete="new-password"
                id="signup-password"
                minLength={8}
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
            <p className="field-hint">Use at least 8 characters.</p>

            <label htmlFor="signup-confirm-password">Confirm Password</label>
            <div className="password-field">
              <input
                autoComplete="new-password"
                id="signup-confirm-password"
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
                type={showConfirmPassword ? 'text' : 'password'}
                value={confirmPassword}
              />
              <button
                aria-label={
                  showConfirmPassword
                    ? 'Hide confirm password'
                    : 'Show confirm password'
                }
                className="visibility-toggle"
                onClick={() => setShowConfirmPassword((visible) => !visible)}
                type="button"
              >
                {showConfirmPassword ? 'Hide' : 'Show'}
              </button>
            </div>

            {error && (
              <p className="form-message form-message-error" role="alert">
                {error}
              </p>
            )}
            {success && (
              <p className="form-message form-message-success" role="status">
                {success}
              </p>
            )}

            <button
              className="submit-button"
              disabled={isSubmitting}
              type="submit"
            >
              {isSubmitting ? 'Creating account...' : 'Create account'}
            </button>
          </form>

          <p className="auth-switch">
            Already have an account? <Link to="/login">Sign in</Link>
          </p>
        </div>
      </section>
    </main>
  )
}
