export interface SpeechRecognitionResultLike {
  readonly isFinal: boolean
  readonly 0?: { readonly transcript: string }
}

export interface SpeechRecognitionEventLike {
  readonly resultIndex: number
  readonly results: ArrayLike<SpeechRecognitionResultLike>
}

export interface SpeechRecognitionErrorEventLike {
  readonly error: string
}

export interface SpeechRecognitionInstanceLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives?: number
  onstart: (() => void) | null
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort?: () => void
}

export type SpeechRecognitionConstructorLike =
  new () => SpeechRecognitionInstanceLike

export interface BrowserSpeechWindow {
  SpeechRecognition?: SpeechRecognitionConstructorLike
  webkitSpeechRecognition?: SpeechRecognitionConstructorLike
  speechSynthesis?: {
    speak: (utterance: SpeechSynthesisUtterance) => void
    cancel: () => void
    getVoices?: () => SpeechSynthesisVoice[]
  }
  SpeechSynthesisUtterance?: new (text?: string) => SpeechSynthesisUtterance
}

function resolveWindow(win?: BrowserSpeechWindow): BrowserSpeechWindow | null {
  if (win) return win
  if (typeof window !== 'undefined') {
    return window as unknown as BrowserSpeechWindow
  }
  return null
}

export function getSpeechRecognitionConstructor(
  win?: BrowserSpeechWindow,
): SpeechRecognitionConstructorLike | null {
  const target = resolveWindow(win)
  if (!target) return null
  return target.SpeechRecognition || target.webkitSpeechRecognition || null
}

export function isSpeechRecognitionSupported(win?: BrowserSpeechWindow): boolean {
  return getSpeechRecognitionConstructor(win) !== null
}

export function isSpeechSynthesisSupported(win?: BrowserSpeechWindow): boolean {
  const target = resolveWindow(win)
  return Boolean(
    target?.speechSynthesis &&
      typeof target.speechSynthesis.speak === 'function' &&
      typeof target.SpeechSynthesisUtterance === 'function',
  )
}

export function mapSpeechRecognitionError(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission was denied. Allow microphone access in your browser settings to use voice input.'
    case 'no-speech':
      return 'No speech was detected. Please try speaking closer to your microphone.'
    case 'audio-capture':
      return 'No microphone was found on this device.'
    case 'network':
      return 'Network error during speech recognition. Please check your connection and try again.'
    case 'aborted':
      return 'Voice input stopped.'
    default:
      return 'Speech recognition failed. You can type or edit your question directly.'
  }
}

export interface VoiceRecognizerOptions {
  lang?: string
  onListeningChange: (listening: boolean) => void
  onTranscript: (text: string, isFinal: boolean) => void
  onError: (message: string) => void
}

export interface VoiceRecognizerController {
  start: () => boolean
  stop: () => void
  dispose: () => void
}

export function createVoiceRecognizer(
  options: VoiceRecognizerOptions,
  win?: BrowserSpeechWindow,
): VoiceRecognizerController {
  const Ctor = getSpeechRecognitionConstructor(win)
  if (!Ctor) {
    return {
      start: () => {
        options.onError(
          'Voice input is not supported in this browser. Please type your question.',
        )
        return false
      },
      stop: () => {},
      dispose: () => {},
    }
  }

  let recognition: SpeechRecognitionInstanceLike | null = null
  let disposed = false

  function cleanup() {
    if (!recognition) return
    recognition.onstart = null
    recognition.onresult = null
    recognition.onerror = null
    recognition.onend = null
    recognition = null
  }

  return {
    start() {
      if (disposed) return false
      if (recognition) {
        try {
          recognition.stop()
        } catch {
          // Ignore stop errors on stale instance.
        }
        cleanup()
      }

      const instance = new Ctor()
      instance.lang = options.lang || 'en-US'
      instance.continuous = false
      instance.interimResults = true
      instance.maxAlternatives = 1

      instance.onstart = () => {
        if (!disposed) options.onListeningChange(true)
      }

      instance.onresult = (event) => {
        if (disposed) return
        let combined = ''
        let hasFinal = false
        for (let i = 0; i < event.results.length; i += 1) {
          const item = event.results[i]
          const part = item?.[0]?.transcript || ''
          combined += part
          if (item?.isFinal) hasFinal = true
        }
        const trimmed = combined.trim()
        if (trimmed) {
          options.onTranscript(trimmed, hasFinal)
        } else if (hasFinal) {
          options.onError(mapSpeechRecognitionError('no-speech'))
        }
      }

      instance.onerror = (event) => {
        if (disposed) return
        options.onListeningChange(false)
        if (event?.error && event.error !== 'aborted') {
          options.onError(mapSpeechRecognitionError(event.error))
        }
      }

      instance.onend = () => {
        if (!disposed) {
          options.onListeningChange(false)
        }
        cleanup()
      }

      recognition = instance
      try {
        instance.start()
        return true
      } catch {
        cleanup()
        options.onListeningChange(false)
        options.onError(
          'Could not start microphone listening. Check permissions and try again.',
        )
        return false
      }
    },

    stop() {
      if (!recognition) return
      try {
        recognition.stop()
      } catch {
        // Ignore stop errors.
      }
      options.onListeningChange(false)
    },

    dispose() {
      disposed = true
      if (recognition) {
        try {
          if (typeof recognition.abort === 'function') {
            recognition.abort()
          } else {
            recognition.stop()
          }
        } catch {
          // Ignore cleanup errors.
        }
      }
      cleanup()
    },
  }
}

export function getAvailableSpeechVoices(
  win?: BrowserSpeechWindow,
): SpeechSynthesisVoice[] {
  const target = resolveWindow(win)
  if (!target?.speechSynthesis?.getVoices) return []
  return target.speechSynthesis.getVoices() || []
}

export function speakAnswerText(
  text: string,
  options: {
    voiceURI?: string
    onStart?: () => void
    onEnd?: () => void
    onError?: () => void
  } = {},
  win?: BrowserSpeechWindow,
): boolean {
  const target = resolveWindow(win)
  if (
    !target?.speechSynthesis ||
    typeof target.SpeechSynthesisUtterance !== 'function'
  ) {
    options.onError?.()
    return false
  }

  const cleaned = text.trim()
  if (!cleaned) return false

  target.speechSynthesis.cancel()
  const utterance = new target.SpeechSynthesisUtterance(cleaned)
  if (options.voiceURI && target.speechSynthesis.getVoices) {
    const match = target.speechSynthesis
      .getVoices()
      .find((v) => v.voiceURI === options.voiceURI)
    if (match) {
      utterance.voice = match
    }
  }

  utterance.onstart = () => options.onStart?.()
  utterance.onend = () => options.onEnd?.()
  utterance.onerror = () => options.onError?.()

  target.speechSynthesis.speak(utterance)
  return true
}

export function stopSpeakingAnswer(win?: BrowserSpeechWindow): void {
  const target = resolveWindow(win)
  target?.speechSynthesis?.cancel()
}
