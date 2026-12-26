import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ApiError } from '../../lib/api'
import { submitOverPrediction } from '../../lib/communityApi'
import type {
  BallRecord,
  MatchDetails,
  PredictionBucket,
  PredictionRecord,
} from '../../types/match'

const PREDICTION_OPTIONS: Array<{ value: PredictionBucket; label: string }> = [
  { value: '0-5', label: '0–5 runs' },
  { value: '6-10', label: '6–10 runs' },
  { value: '11+', label: '11+ runs' },
]

interface OverPredictionCardProps {
  match: MatchDetails
  balls: BallRecord[]
  myPredictions: PredictionRecord[]
  isAuthenticated: boolean
  userRole?: 'fan' | 'admin'
  onPredictionSubmitted: (prediction: PredictionRecord) => void
  isLoadingPredictions: boolean
  predictionsError: string | null
  onRetryPredictions: () => void
}

/**
 * Predicts total runs in the next unstarted over (0-based `over` matches Ball.over).
 * Server strictly enforces locking once the first ball of an over is bowled.
 */
export function OverPredictionCard({
  match,
  balls,
  myPredictions,
  isAuthenticated,
  userRole,
  onPredictionSubmitted,
  isLoadingPredictions,
  predictionsError,
  onRetryPredictions,
}: OverPredictionCardProps) {
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [feedback, setFeedback] = useState<{
    key: string
    tone: 'error' | 'success' | 'warning'
    text: string
  } | null>(null)
  const submissionLock = useRef(false)

  const cycleNumber = match.cycleNumber ?? 1
  const innings = match.currentInnings
  const maxOvers = match.maxOvers ?? 20
  const isMatchCompleted = match.status === 'completed'
  const completedOvers = Math.floor(match.legalBalls / 6)
  const ballInCurrentOver = match.legalBalls % 6
  const cycleBalls = balls.filter(
    (b) => (b.cycleNumber ?? 1) === cycleNumber && b.innings === innings,
  )
  const currentOverHasStarted =
    ballInCurrentOver > 0 ||
    cycleBalls.some((b) => b.over === completedOvers)

  // Target the next over that has not yet started (always 0-based `over`).
  const targetOver = currentOverHasStarted ? completedOvers + 1 : completedOvers
  const noMoreOversInInnings = targetOver >= maxOvers
  const activeOverLabel = noMoreOversInInnings
    ? 'Final over reached'
    : `Over ${targetOver + 1} (${targetOver}.0–${targetOver + 1}.0)`
  const feedbackKey = `${match.matchId}:${cycleNumber}:${innings}:${targetOver}`
  const visibleFeedback = feedback?.key === feedbackKey ? feedback : null

  const existingForTarget = myPredictions.find(
    (p) =>
      (p.cycleNumber ?? 1) === cycleNumber &&
      p.innings === innings &&
      p.over === targetOver,
  )
  const isTargetLocked =
    isMatchCompleted ||
    noMoreOversInInnings ||
    cycleBalls.some((b) => b.over === targetOver)

  const isFan = isAuthenticated && userRole === 'fan'
  const controlsDisabled =
    !isFan || isSubmitting || Boolean(existingForTarget) || isTargetLocked

  const recentScored = myPredictions.filter((p) => p.scored).slice(0, 3)

  async function handleSelectBucket(bucket: PredictionBucket) {
    if (controlsDisabled || submissionLock.current) {
      return
    }
    submissionLock.current = true
    setIsSubmitting(true)
    setFeedback(null)
    try {
      const response = await submitOverPrediction(match.matchId, {
        cycleNumber,
        innings,
        over: targetOver,
        bucket,
      })
      onPredictionSubmitted(response.prediction)
      setFeedback({
        key: feedbackKey,
        tone: 'success',
        text: `Prediction locked: ${bucket} runs for Over ${targetOver + 1}.`,
      })
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setFeedback({
          key: feedbackKey,
          tone: 'warning',
          text: caught.message,
        })
      } else {
        setFeedback({
          key: feedbackKey,
          tone: 'error',
          text:
            caught instanceof Error
              ? caught.message
              : 'Could not submit prediction.',
        })
      }
    } finally {
      submissionLock.current = false
      setIsSubmitting(false)
    }
  }

  return (
    <section
      aria-label="Next over prediction"
      className="section-card community-card"
    >
      <div className="section-header">
        <div>
          <h2>Next-Over Prediction</h2>
          <span className="section-meta">
            {isMatchCompleted
              ? 'Match completed'
              : `Innings ${innings} · ${activeOverLabel}`}
          </span>
        </div>
        <span
          className={`prediction-status-chip ${
            isTargetLocked || existingForTarget
              ? 'prediction-status-locked'
              : 'prediction-status-open'
          }`}
        >
          {isMatchCompleted
            ? 'Closed'
            : existingForTarget
              ? 'Submitted'
              : isTargetLocked
                ? 'Locked'
                : 'Open'}
        </span>
      </div>

      <p className="prediction-helper">
        {isMatchCompleted
          ? 'This match has completed. Predictions are closed.'
          : noMoreOversInInnings
            ? `The final over of Innings ${innings} is already in progress. No further overs remain to predict.`
            : (
              <>
                Pick total runs (including extras) before the first ball of{' '}
                <strong>Over {targetOver + 1}</strong>. Exact:{' '}
                <strong>10 pts</strong> &middot; Adjacent:{' '}
                <strong>3 pts</strong> &middot; Other: <strong>0 pts</strong>.
              </>
            )}
      </p>

      <div
        aria-busy={isLoadingPredictions}
        aria-label={`Choose run bucket for ${activeOverLabel}`}
        className="prediction-buckets"
        role="group"
      >
        {PREDICTION_OPTIONS.map((option) => {
          const isSelected = existingForTarget?.bucket === option.value
          return (
            <button
              aria-pressed={isSelected}
              className={`prediction-bucket-btn${isSelected ? ' prediction-bucket-selected' : ''}`}
              disabled={controlsDisabled}
              key={option.value}
              onClick={() => void handleSelectBucket(option.value)}
              type="button"
            >
              <strong>{option.value}</strong>
              <span>{option.label}</span>
            </button>
          )
        })}
      </div>

      {isAuthenticated && isLoadingPredictions && (
        <p className="prediction-note" role="status">Loading your predictions…</p>
      )}
      {isAuthenticated && predictionsError && (
        <div className="inline-error-banner" role="alert">
          <span>Could not load your predictions: {predictionsError}</span>
          <button className="match-refresh-btn" disabled={isLoadingPredictions} onClick={onRetryPredictions} type="button">
            Retry
          </button>
        </div>
      )}

      {isMatchCompleted ? null : !isAuthenticated ? (
        <p className="prediction-note">
          <Link className="community-inline-link" to="/login">
            Sign in
          </Link>{' '}
          as a fan to submit next-over predictions.
        </p>
      ) : userRole === 'admin' ? (
        <p className="prediction-note">
          Admin accounts cannot submit fan predictions.
        </p>
      ) : existingForTarget ? (
        <p className="prediction-note">
          Your prediction: <strong>{existingForTarget.bucket} runs</strong> for
          Over {targetOver + 1}
          {existingForTarget.scored
            ? ` · Result: ${existingForTarget.actualRuns} runs (+${existingForTarget.pointsAwarded} pts)`
            : ' · Waiting for over to finish'}
        </p>
      ) : noMoreOversInInnings ? null : currentOverHasStarted ? (
        <p className="prediction-note">
          Current over ({completedOvers}.0–{completedOvers + 1}.0) is in progress
          and locked. Predictions open above for Over {targetOver + 1}.
        </p>
      ) : null}

      {visibleFeedback && (
        <p
          className={`community-feedback community-feedback-${visibleFeedback.tone}`}
          role="alert"
        >
          {visibleFeedback.text}
        </p>
      )}

      {recentScored.length > 0 && (
        <div className="prediction-history">
          <p className="info-card-label">Recent Results</p>
          <ul className="prediction-history-list">
            {recentScored.map((item) => (
              <li key={item.id || `${item.cycleNumber ?? 1}-${item.innings}-${item.over}`}>
                <span>
                  {(item.cycleNumber ?? 1) > 1 ? `Cycle ${item.cycleNumber}, ` : ''}
                  Inn {item.innings}, Over {item.over + 1}: picked{' '}
                  <strong>{item.bucket}</strong>, actual{' '}
                  <strong>{item.actualRuns}</strong> ({item.actualBucket})
                </span>
                <span
                  className={`prediction-points-pill${
                    item.pointsAwarded === 10
                      ? ' points-exact'
                      : item.pointsAwarded === 3
                        ? ' points-adjacent'
                        : ' points-zero'
                  }`}
                >
                  +{item.pointsAwarded} pts
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
