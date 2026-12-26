import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import { apiRequest } from '../lib/api'
import { fetchMatches } from '../lib/matchesApi'
import type { MatchDetails } from '../types/match'

interface BackfillProgress {
  matchId: string | null
  status: string
  cursorSeq: number
  scannedBalls: number
  targetBallCount: number
  jobsCreated: number
  lastError?: string | null
}

interface AdminMetrics {
  totalBalls: number
  totalCommentaryRecords: number
  primaryAICount: number
  fallbackProviderAICount: number
  ruleBasedFallbackCount: number
  missingCommentaryCount: number
  pendingJobs: number
  processingJobs: number
  failedJobs: number
  activeProviderCooldowns: Array<{ label?: string; cooldownRemainingMs: number }>
  backfillProgress: BackfillProgress
}

interface MetricsResponse {
  success: boolean
  commentary: AdminMetrics
  modules?: Array<{ label?: string; moduleName?: string; circuitBreakerState?: string; keyConfigured?: boolean }>
}

interface SimulationResponse {
  success: boolean
  simulator?: { running?: boolean }
  match?: MatchDetails
}

const emptyMetrics: AdminMetrics = {
  totalBalls: 0,
  totalCommentaryRecords: 0,
  primaryAICount: 0,
  fallbackProviderAICount: 0,
  ruleBasedFallbackCount: 0,
  missingCommentaryCount: 0,
  pendingJobs: 0,
  processingJobs: 0,
  failedJobs: 0,
  activeProviderCooldowns: [],
  backfillProgress: { matchId: null, status: 'idle', cursorSeq: 0, scannedBalls: 0, targetBallCount: 0, jobsCreated: 0 },
}

export function AdminDashboardPage() {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const [metrics, setMetrics] = useState<AdminMetrics>(emptyMetrics)
  const [modules, setModules] = useState<MetricsResponse['modules']>([])
  const [matches, setMatches] = useState<MatchDetails[]>([])
  const [selectedMatchId, setSelectedMatchId] = useState('')
  const [maxBalls, setMaxBalls] = useState(25)
  const [loading, setLoading] = useState(true)
  const [busyAction, setBusyAction] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const actionLock = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const [result, matchResult] = await Promise.all([
        apiRequest<MetricsResponse>('/admin/ai/metrics'),
        fetchMatches(),
      ])
      setMetrics(result.commentary)
      setModules(result.modules || [])
      setMatches(matchResult.matches)
      setSelectedMatchId((current) => current || matchResult.matches[0]?.matchId || '')
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load admin metrics.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const initialTimer = window.setTimeout(() => void refresh(), 0)
    const timer = window.setInterval(() => void refresh(), 8000)
    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(timer)
    }
  }, [refresh])

  async function runBackfill(action: 'start' | 'pause' | 'resume') {
    if (actionLock.current || !selectedMatchId) return
    actionLock.current = true
    setBusyAction(action)
    setError('')
    setNotice('')
    try {
      const result = await apiRequest<{ success: boolean; result: BackfillProgress }>(
        '/admin/ai/commentary/backfill',
        { method: 'POST', body: JSON.stringify({ action, matchId: selectedMatchId, maxBalls, batchSize: 10 }) },
      )
      setNotice(`Backfill ${result.result.status}. ${result.result.scannedBalls} of ${result.result.targetBallCount} balls scanned.`)
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Backfill request failed.')
    } finally {
      actionLock.current = false
      setBusyAction('')
    }
  }

  async function controlSimulation(action: 'status' | 'start' | 'stop' | 'step') {
    if (actionLock.current || !selectedMatchId) return
    actionLock.current = true
    setBusyAction(`simulation-${action}`)
    setError('')
    try {
      const result = await apiRequest<SimulationResponse>(`/matches/${encodeURIComponent(selectedMatchId)}/simulate`, {
        method: 'POST', body: JSON.stringify({ action }),
      })
      setNotice(action === 'status'
        ? `Simulator is ${result.simulator?.running ? 'running' : 'stopped'}.`
        : `Simulator ${action} request completed.`)
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Simulation control failed.')
    } finally {
      actionLock.current = false
      setBusyAction('')
    }
  }

  async function handleLogout() {
    await logout()
    navigate('/login', { replace: true })
  }

  const progress = metrics.backfillProgress
  const progressPercent = progress.targetBallCount
    ? Math.min(100, Math.round((progress.scannedBalls / progress.targetBallCount) * 100))
    : 0

  return (
    <main className="dashboard-shell admin-shell">
      <header className="dashboard-header">
        <Link aria-label="Krikbuzz Live" className="brand" to="/dashboard">
          <span className="brand-mark">K</span><span><strong>KRIKBUZZ</strong><small>LIVE</small></span>
        </Link>
        <nav className="admin-nav"><Link to="/dashboard">Fan dashboard</Link><button className="logout-button" onClick={() => void handleLogout()} type="button">Sign out</button></nav>
      </header>
      <section className="dashboard-content">
        <p className="eyebrow">ADMIN CONTROL CENTRE · ADMIN</p>
        <h1>Welcome, {user?.name}.</h1>
        <p className="dashboard-email">{user?.email} · Administrator</p>
        {error && <p className="form-message form-message-error" role="alert">{error}</p>}
        {notice && <p className="form-message form-message-success" role="status">{notice}</p>}

        <section className="admin-section" aria-labelledby="admin-overview-title">
          <div className="admin-section-heading"><div><p className="eyebrow">SYSTEM OVERVIEW</p><h2 id="admin-overview-title">AI and match operations</h2></div><button className="logout-button" disabled={loading} onClick={() => void refresh()} type="button">{loading ? 'Refreshing…' : 'Refresh'}</button></div>
          <div className="admin-metric-grid">
            <Metric label="Matches" value={matches.length} />
            <Metric label="Balls" value={metrics.totalBalls} />
            <Metric label="Commentary records" value={metrics.totalCommentaryRecords} />
            <Metric label="Missing commentary" value={metrics.missingCommentaryCount} />
            <Metric label="Pending jobs" value={metrics.pendingJobs} />
            <Metric label="Processing jobs" value={metrics.processingJobs} />
            <Metric label="Failed jobs" value={metrics.failedJobs} />
          </div>
          {loading && <p className="admin-progress-copy" role="status">Loading admin metrics and match overview…</p>}
          <div className="admin-source-grid">
            <Metric label="Primary AI commentary" value={metrics.primaryAICount} detail="AI generated" />
            <Metric label="Fallback provider AI" value={metrics.fallbackProviderAICount} detail="AI generated" />
            <Metric label="Rule based fallback" value={metrics.ruleBasedFallbackCount} detail="Not AI generated" />
          </div>
          <p className="admin-system-status">Commentary AI: <strong>{modules?.find((module) => module.moduleName === 'commentary')?.keyConfigured ? 'configured' : 'not configured'}</strong> · Circuit breaker: <strong>{modules?.find((module) => module.moduleName === 'commentary')?.circuitBreakerState || 'unknown'}</strong> · Active provider cooldowns: <strong>{metrics.activeProviderCooldowns.length}</strong></p>
          <div className="admin-match-list" aria-label="Match overview">
            {matches.map((match) => (
              <Link className="admin-match-row" key={match.matchId} to={`/matches/${encodeURIComponent(match.matchId)}`}>
                <span><strong>{match.title}</strong><small>{match.matchId} · {match.venue}</small></span>
                <span>{match.status.toUpperCase()} · {match.battingTeam} {match.score}/{match.wickets} ({match.currentOver} ov)</span>
              </Link>
            ))}
          </div>
        </section>

        <section className="admin-section" aria-labelledby="backfill-title">
          <p className="eyebrow">HISTORICAL COMMENTARY</p><h2 id="backfill-title">Backfill controls</h2>
          <div className="admin-controls">
            <label>Match<select value={selectedMatchId} onChange={(event) => setSelectedMatchId(event.target.value)}><option value="">Select a match</option>{matches.map((match) => <option key={match.matchId} value={match.matchId}>{match.title} · {match.matchId}</option>)}</select></label>
            <label>Ball budget<input type="number" min={1} max={1000} value={maxBalls} onChange={(event) => setMaxBalls(Math.max(1, Math.min(1000, Number(event.target.value) || 1)))} /></label>
            <button className="dashboard-admin-btn" disabled={!selectedMatchId || Boolean(busyAction)} onClick={() => void runBackfill('start')} type="button">{busyAction === 'start' ? 'Starting…' : 'Start backfill'}</button>
            <button className="logout-button" disabled={!selectedMatchId || Boolean(busyAction)} onClick={() => void runBackfill('pause')} type="button">{busyAction === 'pause' ? 'Pausing…' : 'Pause'}</button>
            <button className="logout-button" disabled={!selectedMatchId || Boolean(busyAction)} onClick={() => void runBackfill('resume')} type="button">{busyAction === 'resume' ? 'Resuming…' : 'Resume'}</button>
          </div>
          <p className="admin-progress-copy">{progress.matchId || 'No backfill yet'} · {progress.status} · {progress.scannedBalls}/{progress.targetBallCount} balls · {progress.jobsCreated} jobs created</p>
          <progress className="admin-progress" max="100" value={progressPercent} aria-label={`Backfill progress ${progressPercent}%`} />
          {progress.lastError && <p className="form-message form-message-error">{progress.lastError}</p>}
        </section>

        <section className="admin-section" aria-labelledby="simulation-title">
          <p className="eyebrow">MATCH OPERATIONS</p><h2 id="simulation-title">Simulator controls</h2>
          <p className="admin-progress-copy">Selected match: {selectedMatchId || 'Choose a match above'}{selectedMatchId ? ` · ${matches.find((match) => match.matchId === selectedMatchId)?.status || 'unknown status'}` : ''}</p>
          <div className="admin-controls">
            {(['status', 'start', 'stop', 'step'] as const).map((action) => <button key={action} className={action === 'start' ? 'dashboard-admin-btn' : 'logout-button'} disabled={!selectedMatchId || Boolean(busyAction)} onClick={() => void controlSimulation(action)} type="button">{busyAction === `simulation-${action}` ? 'Working…' : action === 'step' ? 'Step one ball' : action[0].toUpperCase() + action.slice(1)}</button>)}
          </div>
        </section>
      </section>
    </main>
  )
}

function Metric({ label, value, detail }: { label: string; value: number; detail?: string }) {
  return <article className="admin-metric"><span>{label}</span><strong>{value.toLocaleString()}</strong>{detail && <small>{detail}</small>}</article>
}
