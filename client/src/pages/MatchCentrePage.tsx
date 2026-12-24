import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import { AICommentary } from '../components/match/AICommentary'
import { AskMatch } from '../components/match/AskMatch'
import { BallCommentary } from '../components/match/BallCommentary'
import { CurrentPlayers } from '../components/match/CurrentPlayers'
import { FanChat } from '../components/match/FanChat'
import { LeaderboardCard } from '../components/match/LeaderboardCard'
import { LiveScoreboard } from '../components/match/LiveScoreboard'
import { MatchHeader } from '../components/match/MatchHeader'
import { OverPredictionCard } from '../components/match/OverPredictionCard'
import { RecentBalls } from '../components/match/RecentBalls'
import { useMatchWebSocket } from '../hooks/useMatchWebSocket'
import { fetchCommentary } from '../lib/aiApi'
import { ApiError } from '../lib/api'
import {
  fetchChatMessages,
  fetchLeaderboard,
  fetchMyPredictions,
} from '../lib/communityApi'
import {
  fetchMatch,
  fetchMatchBalls,
  mergeBallsBySeq,
} from '../lib/matchesApi'
import '../styles/matchCentre.css'
import type {
  AuxiliaryWebSocketEvent,
  BallRecord,
  BallWebSocketEvent,
  ChatMessageRecord,
  CommentaryRecord,
  LeaderboardEntry,
  MatchDetails,
  PredictionRecord,
} from '../types/match'

const INITIAL_BALL_LIMIT = 200
const MAX_RECOVERY_PAGES = 10

async function fetchAllBallsSince(
  matchId: string,
  since: number,
  isStillActive: () => boolean,
): Promise<BallRecord[]> {
  let cursor = since
  let hasMore = true
  let pages = 0
  const collected: BallRecord[] = []

  while (hasMore && pages < MAX_RECOVERY_PAGES) {
    const page = await fetchMatchBalls(matchId, {
      since: cursor,
      limit: INITIAL_BALL_LIMIT,
    })
    if (!isStillActive()) {
      return collected
    }
    if (page.balls.length === 0) {
      break
    }
    collected.push(...page.balls)
    cursor = page.balls[page.balls.length - 1].seq
    hasMore = page.hasMore
    pages += 1
  }

  return collected
}

export function MatchCentrePage() {
  const { matchId = 'demo' } = useParams<{ matchId: string }>()
  const { user } = useAuth()

  const [match, setMatch] = useState<MatchDetails | null>(null)
  const [balls, setBalls] = useState<BallRecord[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [isNotFound, setIsNotFound] = useState(false)
  const [wsInitialSeq, setWsInitialSeq] = useState<number | null>(null)

  const [chatMessages, setChatMessages] = useState<ChatMessageRecord[]>([])
  const [isChatLoading, setIsChatLoading] = useState(true)
  const [chatError, setChatError] = useState<string | null>(null)

  const [myPredictions, setMyPredictions] = useState<PredictionRecord[]>([])
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([])
  const [isLeaderboardLoading, setIsLeaderboardLoading] = useState(true)
  const [leaderboardError, setLeaderboardError] = useState<string | null>(null)

  const [commentary, setCommentary] = useState<CommentaryRecord[]>([])
  const [isCommentaryLoading, setIsCommentaryLoading] = useState(true)
  const [commentaryError, setCommentaryError] = useState<string | null>(null)

  const activeMatchIdRef = useRef(matchId)
  const lastSeqRef = useRef(0)
  const matchRefreshTimerRef = useRef<number | null>(null)

  const upsertCommentary = useCallback((incoming: CommentaryRecord) => {
    setCommentary((prev) => {
      const filtered = prev.filter((item) => item.seq !== incoming.seq)
      const next = [incoming, ...filtered].sort((a, b) => b.seq - a.seq)
      return next.length > 100 ? next.slice(0, 100) : next
    })
  }, [])

  const loadCommentary = useCallback(async (targetMatchId: string) => {
    setIsCommentaryLoading(true)
    setCommentaryError(null)
    try {
      const response = await fetchCommentary(targetMatchId, {
        limit: 50,
        order: 'desc',
      })
      if (activeMatchIdRef.current !== targetMatchId) return
      setCommentary(response.commentary)
    } catch (caught) {
      if (activeMatchIdRef.current !== targetMatchId) return
      setCommentaryError(
        caught instanceof Error ? caught.message : 'Unable to load commentary.',
      )
    } finally {
      if (activeMatchIdRef.current === targetMatchId) {
        setIsCommentaryLoading(false)
      }
    }
  }, [])

  const appendChatMessage = useCallback((incoming: ChatMessageRecord) => {
    setChatMessages((prev) => {
      if (incoming.id && prev.some((m) => m.id === incoming.id)) {
        return prev
      }
      const next = [...prev, incoming]
      return next.length > 100 ? next.slice(next.length - 100) : next
    })
  }, [])

  const loadChat = useCallback(async (targetMatchId: string) => {
    setIsChatLoading(true)
    setChatError(null)
    try {
      const response = await fetchChatMessages(targetMatchId, 50)
      if (activeMatchIdRef.current !== targetMatchId) return
      setChatMessages(response.messages)
    } catch (caught) {
      if (activeMatchIdRef.current !== targetMatchId) return
      setChatError(
        caught instanceof Error ? caught.message : 'Unable to load chat.',
      )
    } finally {
      if (activeMatchIdRef.current === targetMatchId) {
        setIsChatLoading(false)
      }
    }
  }, [])

  const loadLeaderboard = useCallback(async (targetMatchId: string) => {
    setIsLeaderboardLoading(true)
    setLeaderboardError(null)
    try {
      const response = await fetchLeaderboard(targetMatchId, 50)
      if (activeMatchIdRef.current !== targetMatchId) return
      setLeaderboard(response.leaderboard)
    } catch (caught) {
      if (activeMatchIdRef.current !== targetMatchId) return
      setLeaderboardError(
        caught instanceof Error
          ? caught.message
          : 'Unable to load leaderboard.',
      )
    } finally {
      if (activeMatchIdRef.current === targetMatchId) {
        setIsLeaderboardLoading(false)
      }
    }
  }, [])

  const loadMyPredictions = useCallback(
    async (targetMatchId: string) => {
      if (!user) {
        setMyPredictions([])
        return
      }
      try {
        const response = await fetchMyPredictions(targetMatchId)
        if (activeMatchIdRef.current !== targetMatchId) return
        setMyPredictions(response.predictions)
      } catch {
        // Non-blocking: UI still works and backend enforces duplicates/locking.
      }
    },
    [user],
  )

  const scheduleMatchSummaryRefresh = useCallback((targetMatchId: string) => {
    if (matchRefreshTimerRef.current !== null) {
      return
    }
    matchRefreshTimerRef.current = window.setTimeout(() => {
      matchRefreshTimerRef.current = null
      void fetchMatch(targetMatchId)
        .then((response) => {
          if (activeMatchIdRef.current !== targetMatchId) {
            return
          }
          setMatch((prev) => {
            if (!prev || response.match.lastSeq >= prev.lastSeq) {
              return response.match
            }
            return prev
          })
        })
        .catch(() => {
          // Keep existing UI state; next live snapshot or manual refresh will resync.
        })
    }, 150)
  }, [])

  const loadMatchData = useCallback(
    async ({ initial = false, manual = false } = {}) => {
      const requestedMatchId = matchId

      if (initial) {
        setIsLoading(true)
        setError(null)
        setIsNotFound(false)
        setWsInitialSeq(null)
      } else if (manual) {
        setIsRefreshing(true)
      }

      try {
        const since = initial ? 0 : lastSeqRef.current
        const [matchResponse, incomingBalls] = await Promise.all([
          fetchMatch(requestedMatchId),
          fetchAllBallsSince(
            requestedMatchId,
            since,
            () => activeMatchIdRef.current === requestedMatchId,
          ),
        ])

        if (activeMatchIdRef.current !== requestedMatchId) {
          return
        }

        const highestIncomingSeq =
          incomingBalls.length > 0
            ? incomingBalls[incomingBalls.length - 1].seq
            : 0
        const latestBallSeq = initial
          ? highestIncomingSeq
          : Math.max(lastSeqRef.current, highestIncomingSeq)
        const latestSeq = Math.max(latestBallSeq, matchResponse.match.lastSeq)

        setMatch(matchResponse.match)
        setBalls((prev) => {
          const next = initial
            ? mergeBallsBySeq([], incomingBalls)
            : mergeBallsBySeq(prev, incomingBalls)
          if (next.length > 0) {
            lastSeqRef.current = Math.max(
              lastSeqRef.current,
              next[next.length - 1].seq,
            )
          }
          return next
        })
        lastSeqRef.current = Math.max(lastSeqRef.current, latestSeq)

        if (initial) {
          setWsInitialSeq(latestBallSeq)
        }
        setError(null)
        setRefreshError(null)
        setIsNotFound(false)
      } catch (caught) {
        if (activeMatchIdRef.current !== requestedMatchId) {
          return
        }

        if (caught instanceof ApiError && caught.status === 404) {
          setIsNotFound(true)
          setMatch(null)
          setWsInitialSeq(null)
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
          setRefreshError(message)
        }
      } finally {
        if (activeMatchIdRef.current === requestedMatchId) {
          setIsLoading(false)
          setIsRefreshing(false)
        }
      }
    },
    [matchId],
  )

  const handleBallEvent = useCallback(
    (event: BallWebSocketEvent) => {
      if (activeMatchIdRef.current !== event.matchId) {
        return
      }

      const { type: _eventType, matchSnapshot, ...ballRecord } = event
      void _eventType

      setBalls((prev) => {
        const next = mergeBallsBySeq(prev, [ballRecord])
        if (next.length > 0) {
          lastSeqRef.current = Math.max(
            lastSeqRef.current,
            next[next.length - 1].seq,
          )
        }
        return next
      })

      if (matchSnapshot) {
        setMatch((prev) => {
          if (!prev) {
            return null
          }
          if (matchSnapshot.lastSeq < prev.lastSeq) {
            return prev
          }
          return {
            ...prev,
            status: matchSnapshot.status,
            maxInnings: matchSnapshot.maxInnings ?? prev.maxInnings,
            maxOvers: matchSnapshot.maxOvers ?? prev.maxOvers,
            currentInnings: matchSnapshot.currentInnings,
            firstInningsScore:
              matchSnapshot.firstInningsScore !== undefined
                ? matchSnapshot.firstInningsScore
                : prev.firstInningsScore,
            target:
              matchSnapshot.target !== undefined
                ? matchSnapshot.target
                : prev.target,
            result:
              matchSnapshot.result !== undefined
                ? matchSnapshot.result
                : prev.result,
            score: matchSnapshot.score,
            batRuns: matchSnapshot.batRuns,
            wickets: matchSnapshot.wickets,
            legalBalls: matchSnapshot.legalBalls,
            totalDeliveries: matchSnapshot.totalDeliveries,
            currentOver: matchSnapshot.currentOver,
            currentRunRate: matchSnapshot.currentRunRate,
            extras: matchSnapshot.extras,
            battingTeam: matchSnapshot.battingTeam,
            bowlingTeam: matchSnapshot.bowlingTeam,
            currentBatsman: matchSnapshot.currentBatsman,
            nonStriker: matchSnapshot.nonStriker,
            currentBowler: matchSnapshot.currentBowler,
            lastSeq: matchSnapshot.lastSeq,
            updatedAt: matchSnapshot.updatedAt,
          }
        })
      } else {
        // Replayed historical balls omit matchSnapshot — sync authoritative score from backend.
        scheduleMatchSummaryRefresh(event.matchId)
      }

      setRefreshError(null)
    },
    [scheduleMatchSummaryRefresh],
  )

  const recoverMissingBalls = useCallback(
    async (fromSeq: number): Promise<BallRecord[]> => {
      const requestedMatchId = activeMatchIdRef.current
      const recovered = await fetchAllBallsSince(
        requestedMatchId,
        fromSeq,
        () => activeMatchIdRef.current === requestedMatchId,
      )
      scheduleMatchSummaryRefresh(requestedMatchId)
      return recovered
    },
    [scheduleMatchSummaryRefresh],
  )

  const handleAuxiliaryEvent = useCallback(
    (event: AuxiliaryWebSocketEvent) => {
      if (activeMatchIdRef.current !== event.matchId) {
        return
      }
      if (event.type === 'chat_message') {
        appendChatMessage(event.message)
      } else if (event.type === 'leaderboard_updated') {
        void loadLeaderboard(event.matchId)
        if (user) {
          void loadMyPredictions(event.matchId)
        }
      } else if (event.type === 'commentary') {
        upsertCommentary({
          matchId: event.matchId,
          seq: event.seq,
          innings: event.innings,
          over: event.over,
          ball: event.ball,
          text: event.text,
          status: event.status,
          errorCode: event.errorCode ?? null,
          generatedAt: event.generatedAt,
        })
      }
    },
    [
      appendChatMessage,
      loadLeaderboard,
      loadMyPredictions,
      upsertCommentary,
      user,
    ],
  )

  const { connectionStatus, reconnectAttempt, reconnectNow, syncProcessedSeq } =
    useMatchWebSocket({
      matchId,
      initialSeq: wsInitialSeq ?? 0,
      enabled: wsInitialSeq !== null && Boolean(match) && !isNotFound,
      onBallEvent: handleBallEvent,
      onAuxiliaryEvent: handleAuxiliaryEvent,
      recoverMissingBalls,
    })

  // Initial load on mount or matchId route change.
  const initialLoadRef = useRef(loadMatchData)
  useEffect(() => {
    initialLoadRef.current = loadMatchData
  }, [loadMatchData])

  useEffect(() => {
    activeMatchIdRef.current = matchId
    lastSeqRef.current = 0

    let cancelled = false
    const run = async () => {
      if (cancelled) return
      await Promise.all([
        initialLoadRef.current({ initial: true }),
        loadChat(matchId),
        loadLeaderboard(matchId),
        loadCommentary(matchId),
      ])
    }
    void run()

    return () => {
      cancelled = true
      if (matchRefreshTimerRef.current !== null) {
        window.clearTimeout(matchRefreshTimerRef.current)
        matchRefreshTimerRef.current = null
      }
    }
  }, [loadChat, loadCommentary, loadLeaderboard, matchId])

  useEffect(() => {
    if (!user) {
      return
    }
    let cancelled = false
    void fetchMyPredictions(matchId)
      .then((response) => {
        if (!cancelled && activeMatchIdRef.current === matchId) {
          setMyPredictions(response.predictions)
        }
      })
      .catch(() => {
        // Non-blocking: backend enforces duplicate & locking rules.
      })
    return () => {
      cancelled = true
    }
  }, [matchId, user])

  async function handleRefresh() {
    if (!match) {
      await loadMatchData({ initial: true })
      return
    }
    await loadMatchData({ manual: true })
    syncProcessedSeq(lastSeqRef.current)
    if (connectionStatus !== 'connected') {
      reconnectNow()
    }
  }

  return (
    <div className="match-shell">
      <MatchHeader
        connectionStatus={connectionStatus}
        isAuthenticated={Boolean(user)}
        isRefreshing={isRefreshing}
        match={match}
        onRefresh={() => {
          void handleRefresh()
        }}
        reconnectAttempt={reconnectAttempt}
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
              onClick={() => {
                void handleRefresh()
              }}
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

            {refreshError && (
              <div className="inline-error-banner" role="alert">
                <span>Live sync warning: {refreshError}</span>
                <button
                  className="match-refresh-btn"
                  onClick={() => {
                    void handleRefresh()
                  }}
                  type="button"
                >
                  Retry
                </button>
              </div>
            )}
            <LiveScoreboard match={match} />
            <CurrentPlayers match={match} />
            <RecentBalls balls={balls} />

            <div className="community-grid">
              <AICommentary
                balls={balls}
                commentary={commentary}
                error={commentaryError}
                isLoading={isCommentaryLoading}
                matchStatus={match.status}
                onRetry={() => {
                  void loadCommentary(match.matchId)
                }}
              />
              <AskMatch
                isAuthenticated={Boolean(user)}
                matchId={match.matchId}
              />
            </div>

            <div className="community-grid">
              <FanChat
                isAuthenticated={Boolean(user)}
                isLoading={isChatLoading}
                loadError={chatError}
                matchId={match.matchId}
                messages={chatMessages}
                onMessageSent={appendChatMessage}
                onRetry={() => {
                  void loadChat(match.matchId)
                }}
                userRole={user?.role}
              />

              <div className="community-stack">
                <OverPredictionCard
                  balls={balls}
                  isAuthenticated={Boolean(user)}
                  match={match}
                  myPredictions={user ? myPredictions : []}
                  onPredictionSubmitted={(prediction) => {
                    setMyPredictions((prev) => [
                      prediction,
                      ...prev.filter(
                        (p) =>
                          !(
                            p.innings === prediction.innings &&
                            p.over === prediction.over
                          ),
                      ),
                    ])
                  }}
                  userRole={user?.role}
                />

                <LeaderboardCard
                  currentUserId={user?.id}
                  entries={leaderboard}
                  error={leaderboardError}
                  isLoading={isLeaderboardLoading}
                  onRetry={() => {
                    void loadLeaderboard(match.matchId)
                  }}
                />
              </div>
            </div>

            <BallCommentary balls={balls} />
          </>
        ) : (
          <section className="state-card">
            <h2>No match data available</h2>
            <p>There is currently no active match data for this ID.</p>
            <button
              className="retry-button"
              onClick={() => {
                void handleRefresh()
              }}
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
