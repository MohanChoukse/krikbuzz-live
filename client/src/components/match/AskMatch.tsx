import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { askMatchQuestion, getAIStatusLabel } from '../../lib/aiApi'
import { ApiError } from '../../lib/api'
import {
  createVoiceRecognizer,
  getAvailableSpeechVoices,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speakAnswerText,
  stopSpeakingAnswer,
  type VoiceRecognizerController,
} from '../../lib/voiceAskMatch'
import type { AIProviderStatus } from '../../types/match'

const MAX_QUESTION_LENGTH = 300
const EXAMPLE_QUESTIONS = [
  'What is the current run rate?',
  'Who is the top scorer?',
  'How many boundaries have been hit?',
  'What happened on the last ball?',
]

interface QAPair {
  id: string
  question: string
  answer: string
}

interface AskMatchProps {
  matchId: string
  isAuthenticated: boolean
  aiStatus?: AIProviderStatus | null
}

export function AskMatch({ matchId, isAuthenticated, aiStatus }: AskMatchProps) {
  const [question, setQuestion] = useState('')
  const [lastFailedQuestion, setLastFailedQuestion] = useState<string | null>(
    null,
  )
  const [history, setHistory] = useState<QAPair[]>([])
  const [isAsking, setIsAsking] = useState(false)
  const [error, setError] = useState<{
    tone: 'warning' | 'error'
    text: string
  } | null>(null)

  const [sttSupported] = useState(() => isSpeechRecognitionSupported())
  const [ttsSupported] = useState(() => isSpeechSynthesisSupported())
  const [isListening, setIsListening] = useState(false)
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const [autoSpeak, setAutoSpeak] = useState(false)
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() =>
    getAvailableSpeechVoices(),
  )
  const [selectedVoiceURI, setSelectedVoiceURI] = useState('')

  const recognizerRef = useRef<VoiceRecognizerController | null>(null)
  const nextQaIdRef = useRef(0)
  const requestLockRef = useRef(false)
  const componentActiveRef = useRef(true)

  useEffect(() => {
    componentActiveRef.current = true
    const controller = createVoiceRecognizer({
      onListeningChange: setIsListening,
      onTranscript: (transcript) => {
        setVoiceError(null)
        setQuestion(transcript.slice(0, MAX_QUESTION_LENGTH))
      },
      onError: (message) => {
        setVoiceError(message)
      },
    })
    recognizerRef.current = controller

    return () => {
      componentActiveRef.current = false
      requestLockRef.current = false
      controller.dispose()
      recognizerRef.current = null
      stopSpeakingAnswer()
    }
  }, [])

  useEffect(() => {
    if (!ttsSupported || typeof window === 'undefined' || !window.speechSynthesis) {
      return
    }
    const synth = window.speechSynthesis
    const syncVoices = () => {
      const next = getAvailableSpeechVoices()
      setVoices(next)
    }
    syncVoices()
    synth.addEventListener?.('voiceschanged', syncVoices)
    return () => {
      synth.removeEventListener?.('voiceschanged', syncVoices)
    }
  }, [ttsSupported])

  function handleSpeak(id: string, text: string) {
    if (!ttsSupported) return
    speakAnswerText(text, {
      voiceURI: selectedVoiceURI || undefined,
      onStart: () => setSpeakingId(id),
      onEnd: () => setSpeakingId((curr) => (curr === id ? null : curr)),
      onError: () => setSpeakingId((curr) => (curr === id ? null : curr)),
    })
  }

  function handleStopSpeaking() {
    stopSpeakingAnswer()
    setSpeakingId(null)
  }

  function handleToggleVoiceInput() {
    if (!isAuthenticated || isAsking) return
    setVoiceError(null)
    if (isListening) {
      recognizerRef.current?.stop()
      return
    }
    recognizerRef.current?.start()
  }

  async function submitQuestion(rawQuestion: string) {
    if (!isAuthenticated || isAsking || requestLockRef.current) {
      return
    }
    const cleaned = rawQuestion.trim()
    if (!cleaned) {
      setError({ tone: 'error', text: 'Enter a question about this match.' })
      return
    }
    if (cleaned.length > MAX_QUESTION_LENGTH) {
      setError({
        tone: 'error',
        text: `Question cannot exceed ${MAX_QUESTION_LENGTH} characters.`,
      })
      return
    }

    if (isListening) {
      recognizerRef.current?.stop()
    }

    requestLockRef.current = true
    setIsAsking(true)
    setError(null)
    setQuestion(cleaned)
    try {
      const response = await askMatchQuestion(matchId, cleaned)
      if (!componentActiveRef.current) return
      nextQaIdRef.current += 1
      const nextId = `qa-${nextQaIdRef.current}`
      setHistory((prev) => [
        ...prev,
        {
          id: nextId,
          question: cleaned,
          answer: response.answer,
        },
      ])
      setQuestion('')
      setLastFailedQuestion(null)
      if (autoSpeak && ttsSupported) {
        handleSpeak(nextId, response.answer)
      }
    } catch (caught) {
      if (!componentActiveRef.current) return
      setLastFailedQuestion(cleaned)
      const isTemporary =
        caught instanceof ApiError &&
        (caught.status === 429 || caught.status === 503)
      setError({
        tone: isTemporary ? 'warning' : 'error',
        text:
          caught instanceof Error
            ? caught.message
            : 'The match assistant is temporarily unavailable. Please try again shortly.',
      })
    } finally {
      requestLockRef.current = false
      if (componentActiveRef.current) setIsAsking(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitQuestion(question)
  }

  return (
    <section
      aria-label="Ask the Match AI assistant"
      className="section-card community-card"
    >
      <div className="section-header">
        <h2>Ask the Match</h2>
        <span className="section-meta">
          {aiStatus
            ? aiStatus.available
              ? `${getAIStatusLabel(aiStatus)} · grounded`
              : getAIStatusLabel(aiStatus)
            : 'Grounded in live stats'}
        </span>
      </div>

      {history.length === 0 ? (
        <div className="ask-empty">
          <p className="ask-empty-title">
            Ask a question by text or voice using verified match data from
            MongoDB.
          </p>
          <div className="ask-suggestions">
            {EXAMPLE_QUESTIONS.map((sample) => (
              <button
                className="ask-chip-btn"
                disabled={!isAuthenticated || isAsking}
                key={sample}
                onClick={() => {
                  void submitQuestion(sample)
                }}
                type="button"
              >
                {sample}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <ol aria-label="Question and answer history" aria-live="polite" aria-relevant="additions" className="ask-history-list" role="log">
          {history.map((item) => {
            const isSpeakingThis = speakingId === item.id
            return (
              <li className="ask-history-item" key={item.id}>
                <p className="ask-question-bubble">
                  <span className="ask-role-label">You</span>
                  {item.question}
                </p>
                <div className="ask-answer-bubble">
                  <span className="ask-role-label">Assistant</span>
                  <p style={{ margin: 0 }}>{item.answer}</p>
                  {ttsSupported && (
                    <div
                      style={{
                        display: 'flex',
                        gap: 8,
                        marginTop: 8,
                      }}
                    >
                      {isSpeakingThis ? (
                        <button
                          aria-label="Stop reading answer aloud"
                          className="match-refresh-btn"
                          onClick={handleStopSpeaking}
                          type="button"
                        >
                          Stop speaking
                        </button>
                      ) : (
                        <button
                          aria-label="Read answer aloud"
                          className="match-refresh-btn"
                          onClick={() => handleSpeak(item.id, item.answer)}
                          type="button"
                        >
                          Speak answer
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}

      {isListening && (
        <p className="ask-loading-note" role="status">
          Listening... speak your match question, then review or press Ask.
        </p>
      )}

      {isAsking && (
        <p className="ask-loading-note" role="status">
          Checking match stats and preparing answer...
        </p>
      )}

      <form className="chat-form" onSubmit={handleSubmit}>
        <label className="sr-only" htmlFor="ask-match-input">
          Ask a question about this match
        </label>
        <div className="chat-input-row ask-input-row">
          <input
            aria-describedby="ask-match-hint"
            className="chat-input"
            disabled={!isAuthenticated || isAsking}
            id="ask-match-input"
            maxLength={MAX_QUESTION_LENGTH}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={
              isAuthenticated
                ? 'Ask by typing or using the microphone...'
                : 'Sign in to ask questions about this match'
            }
            type="text"
            value={question}
          />
          <button
            aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
            aria-pressed={isListening}
            className="match-refresh-btn"
            disabled={!isAuthenticated || isAsking || !sttSupported}
            onClick={handleToggleVoiceInput}
            title={
              sttSupported
                ? isListening
                  ? 'Stop listening'
                  : 'Ask using microphone'
                : 'Voice input is not supported in this browser'
            }
            type="button"
          >
            {isListening ? 'Stop Mic' : 'Mic'}
          </button>
          <button
            className="chat-send-btn"
            disabled={!isAuthenticated || isAsking || question.trim().length === 0}
            type="submit"
          >
            {isAsking ? 'Asking...' : 'Ask'}
          </button>
        </div>

        <div
          className="chat-form-footer"
          id="ask-match-hint"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          {isAuthenticated ? (
            <span>
              Answers only from verified match data &middot; {question.length}/
              {MAX_QUESTION_LENGTH}
            </span>
          ) : (
            <span>
              <Link className="community-inline-link" to="/login">
                Sign in
              </Link>{' '}
              to use Ask the Match.
            </span>
          )}

          {ttsSupported ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <label htmlFor="ask-match-auto-speak" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input
                  checked={autoSpeak}
                  id="ask-match-auto-speak"
                  name="autoSpeak"
                  onChange={(event) => {
                    const checked = event.target.checked
                    setAutoSpeak(checked)
                    if (!checked) handleStopSpeaking()
                  }}
                  type="checkbox"
                />
                <span>Speak new answers</span>
              </label>
              {voices.length > 0 && (
                <select
                  aria-label="Select speech voice"
                  id="ask-match-voice"
                  name="speechVoice"
                  onChange={(event) => setSelectedVoiceURI(event.target.value)}
                  style={{ maxWidth: 160, fontSize: 12 }}
                  value={selectedVoiceURI}
                >
                  <option value="">Default voice</option>
                  {voices.slice(0, 15).map((voice) => (
                    <option key={voice.voiceURI} value={voice.voiceURI}>
                      {voice.name} ({voice.lang})
                    </option>
                  ))}
                </select>
              )}
            </div>
          ) : (
            <span>Speech playback unavailable in this browser</span>
          )}
        </div>

        {!sttSupported && isAuthenticated && (
          <p className="ask-empty-title" role="note" style={{ marginTop: 6, marginBottom: 0 }}>
            Voice input is unavailable in this browser; type your question above.
          </p>
        )}

        {voiceError && (
          <p className="community-feedback community-feedback-warning" role="alert">
            {voiceError}
          </p>
        )}

        {error && (
          <div
            className={`community-feedback community-feedback-${error.tone}`}
            role="alert"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>{error.text}</span>
            {lastFailedQuestion && (
              <button
                className="match-refresh-btn"
                disabled={isAsking}
                onClick={() => {
                  void submitQuestion(lastFailedQuestion)
                }}
                type="button"
              >
                Retry
              </button>
            )}
          </div>
        )}
      </form>
    </section>
  )
}
