import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import { BallCommentary } from '../components/match/BallCommentary'
import { CurrentPlayers } from '../components/match/CurrentPlayers'
import { LiveScoreboard } from '../components/match/LiveScoreboard'
import { MatchHeader } from '../components/match/MatchHeader'
import { RecentBalls } from '../components/match/RecentBalls'
import { ApiError } from '../lib/api'
import {
  fetchMatch,
  fetchMatchBalls,
  mergeBallsBySeq,
} from '../lib/matchesApi'
import '../styles/matchCentre.css'
import type { BallRecord, MatchDetails, SimulatorStatus } from '../types/match'

const POLL_INTERVAL_MS = 2500
const INITIAL_BALL_LIMIT = 200
const INCREMENTAL_BALL_LIMIT = 50

export function MatchCentrePage() {
  const { matchId = 'demo' } = useParams<{ matchId: string }>()
  const { user } = useAuth()

  const [match, setMatch] = useState<MatchDetails | null>(null)
  const [simulator, setSimulator] = useState<SimulatorStatus | null>(null)
  const [balls, setBalls] = useState<BallRecord[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pollError, setPollError] = useState<string | null>(null)
  const [isNotFound, setIsNotFound] = useState(false)

  const lastSeqRef = useRef(0)
  const isFetchingRef = useRef(false)
  const activeMatchIdRef = useRef(matchId)

  const syncMatchData = useCallback(
    async ({ initial = false, manual = false } = {}) => {
      if (isFetchingRef.current) {
        return
      }
      isFetchingRef.current = true
      const requestedMatchId = matchId

      if (initial) {
        setIsLoading(true)
        setError(null)
        setIsNotFound(false)
      } else if (manual) {
        setIsRefreshing(true)
      }

      try {
        const since = initial ? 0 : lastSeqRef.current
        const limit = initial ? INITIAL_BALL_LIMIT : INCREMENTAL_BALL_LIMIT

        const [matchResponse, ballsResponse] = await Promise.all([
          fetchMatch(requestedMatchId),
          fetchMatchBalls(requestedMatchId, { since, limit }),
        ])

        if (activeMatchIdRef.current !== requestedMatchId) {
          return
        }

        // If the server already has more balls than the first page, catch up cleanly.
        let incomingBalls = ballsResponse.balls
        let hasMore = ballsResponse.hasMore
        let cursor =
          incomingBalls.length > 0
            ? incomingBalls[incomingBalls.length - 1].seq
            : since

        let pagesFetched = 0
        while (hasMore && pagesFetched < 10) {
          const nextPage = await fetchMatchBalls(requestedMatchId, {
            since: cursor,
            limit: INITIAL_BALL_LIMIT,
          })
          if (activeMatchIdRef.current !== requestedMatchId) {
            return
          }
          if (nextPage.balls.length === 0) {
            break
          }
          incomingBalls = incomingBalls.concat(nextPage.balls)
          cursor = nextPage.balls[nextPage.balls.length - 1].seq
          hasMore = nextPage.hasMore
          pagesFetched += 1
        }

        setMatch(matchResponse.match)
        setSimulator(matchResponse.simulator)
        setBalls((prev) => {
          const merged = initial
            ? mergeBallsBySeq([], incomingBalls)
            : mergeBallsBySeq(prev, incomingBalls)
          if (merged.length > 0) {
            lastSeqRef.current = merged[merged.length - 1].seq
          }
          return merged
        })
        setError(null)
        setPollError(null)
        setIsNotFound(false)
      } catch (caught) {
        if (activeMatchIdRef.current !== requestedMatchId) {
          return
        }

        if (caught instanceof ApiError && caught.status === 404) {
          setIsNotFound(true)
          setMatch(null)
          setError('This match could not be found.')
          return
        }

        const message =
          caught instanceof Error
            ? caught.message
            : 'Unable to load live match data.'

        if (initial) {
          setError(message)
        } else {
          setPollError(message)
        }
      } finally {
        if (activeMatchIdRef.current === requestedMatchId) {
          setIsLoading(false)
          setIsRefreshing(false)
        }
        isFetchingRef.current = false
      }
    },
    [matchId],
  )

  useEffect(() => {
    activeMatchIdRef.current = matchId
    lastSeqRef.current = 0

    let cancelled = false
    const startFetch = async () => {
      if (cancelled) return
      await syncMatchData({ initial: true })
    }
    void startFetch()

    // Polling loop kept isolated so WebSocket push/replay can replace it in Task 3.
    const intervalId = window.setInterval(() => {
      if (!cancelled && document.visibilityState === 'visible') {
        void syncMatchData()
      }
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      window.clearInterval(intervalId)
    }
  }, [matchId, syncMatchData])

  function handleRetry() {
    void syncMatchData({ initial: !match, manual: Boolean(match) })
  }

  return (
    <div className="match-shell">
      <MatchHeader
        isAuthenticated={Boolean(user)}
        isRefreshing={isRefreshing}
        match={match}
        onRefresh={handleRetry}
        simulator={simulator}
      />

      <main aria-live="polite" className="match-container">
        {isLoading ? (
          <section className="state-card" role="status">
            <h2>Loading live match...</h2>
            <p>Fetching the latest scorecard and ball-by-ball history.</p>
          </section>
        ) : error && !match ? (
          <section className="state-card" role="alert">
            <h2>{isNotFound ? 'Match not found' : 'Could not load match'}</h2>
            <p>{error}</p>
            <button
              className="retry-button"
              onClick={handleRetry}
              type="button"
            >
              Retry
            </button>
          </section>
        ) : match ? (
          <>
            <section aria-label="Match overview" className="match-header-meta">
              <div className="match-title-block">
                <p className="eyebrow">
                  {match.format.toUpperCase()} &middot; INNINGS{' '}
                  {match.currentInnings}
                </p>
                <h1>{match.title}</h1>
                <p className="match-venue">{match.venue}</p>
              </div>
            </section>

            {pollError && (
              <div className="inline-error-banner" role="alert">
                <span>Live update interrupted: {pollError}</span>
                <button
                  className="match-refresh-btn"
                  onClick={handleRetry}
                  type="button"
                >
                  Retry
                </button>
              </div>
            )}
            <LiveScoreboard match={match} />
            <CurrentPlayers match={match} />
            <RecentBalls balls={balls} />
            <BallCommentary balls={balls} />
          </>
        ) : (
          <section className="state-card">
            <h2>No match data available</h2>
            <p>There is currently no active match data for this ID.</p>
            <button
              className="retry-button"
              onClick={handleRetry}
              type="button"
            >
              Retry
            </button>
          </section>
        )}
      </main>
    </div>
  )
}
