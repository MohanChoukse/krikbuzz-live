import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  classifyCacheStrategy,
  loadOfflineMatchSnapshot,
  saveOfflineMatchSnapshot,
} from '../src/lib/pwa.ts'
import {
  createVoiceRecognizer,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speakAnswerText,
  stopSpeakingAnswer,
  type BrowserSpeechWindow,
  type SpeechRecognitionInstanceLike,
} from '../src/lib/voiceAskMatch.ts'
import type { MatchDetails } from '../src/types/match.ts'

test('PWA manifest, icons, and service worker exist and are valid', () => {
  const publicDir = path.resolve('public')
  const manifestPath = path.join(publicDir, 'manifest.webmanifest')
  const swPath = path.join(publicDir, 'sw.js')

  assert.equal(fs.existsSync(manifestPath), true)
  assert.equal(fs.existsSync(swPath), true)

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    name: string
    short_name: string
    display: string
    start_url: string
    icons: Array<{ src: string }>
  }
  assert.equal(manifest.name, 'Krikbuzz Live')
  assert.equal(manifest.short_name, 'Krikbuzz')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.ok(manifest.icons.length >= 2)

  for (const icon of manifest.icons) {
    const iconFile = path.join(publicDir, icon.src.replace(/^\//, ''))
    assert.equal(fs.existsSync(iconFile), true, `Missing icon ${icon.src}`)
  }

  const swSource = fs.readFileSync(swPath, 'utf8')
  assert.match(swSource, /SKIP_WAITING/)
  assert.match(swSource, /showNotification/)
  assert.match(swSource, /notificationclick/)
})

test('PWA cache strategy keeps auth, admin, predictions, chat, and mutations network-only', () => {
  assert.equal(classifyCacheStrategy('/api/auth/login', 'POST'), 'network-only')
  assert.equal(classifyCacheStrategy('/api/auth/me', 'GET'), 'network-only')
  assert.equal(classifyCacheStrategy('/api/admin/ai/metrics', 'GET'), 'network-only')
  assert.equal(classifyCacheStrategy('/api/notifications/status', 'GET'), 'network-only')
  assert.equal(classifyCacheStrategy('/api/matches/demo/predictions/me', 'GET'), 'network-only')
  assert.equal(classifyCacheStrategy('/api/matches/demo/predictions', 'POST'), 'network-only')
  assert.equal(classifyCacheStrategy('/api/matches/demo/chat', 'POST'), 'network-only')
  assert.equal(classifyCacheStrategy('/api/matches/demo/ask', 'POST'), 'network-only')

  assert.equal(classifyCacheStrategy('/api/matches/demo', 'GET'), 'network-first')
  assert.equal(classifyCacheStrategy('/api/matches/demo/balls', 'GET'), 'network-first')
  assert.equal(classifyCacheStrategy('/assets/index.js', 'GET'), 'cache-first')
})

test('PWA offline match snapshot saves and loads safely', () => {
  const store = new Map<string, string>()
  ;(globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
  }

  const sampleMatch: MatchDetails = {
    matchId: 'demo',
    title: 'India vs Australia',
    format: 'T20',
    venue: 'MCG',
    status: 'live',
    teams: ['India', 'Australia'],
    currentInnings: 1,
    score: 88,
    wickets: 2,
    legalBalls: 54,
    overs: '9.0',
    runRate: 9.78,
    extras: { total: 2, wides: 1, noBalls: 1, byes: 0, legByes: 0 },
    battingTeam: 'India',
    bowlingTeam: 'Australia',
    currentBatter: 'Batter',
    currentBowler: 'Bowler',
    lastSeq: 56,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:01:00.000Z',
  }

  saveOfflineMatchSnapshot('demo', sampleMatch)
  const loaded = loadOfflineMatchSnapshot('demo')
  assert.ok(loaded)
  assert.equal(loaded.match.score, 88)
  assert.ok(loaded.savedAt)
})

test('Voice Ask Match handles browser support, transcription, errors, and TTS', () => {
  const unsupportedWin: BrowserSpeechWindow = {}
  assert.equal(isSpeechRecognitionSupported(unsupportedWin), false)
  assert.equal(isSpeechSynthesisSupported(unsupportedWin), false)

  let unsupportedError = ''
  const unsupportedCtrl = createVoiceRecognizer(
    {
      onListeningChange: () => {},
      onTranscript: () => {},
      onError: (msg) => {
        unsupportedError = msg
      },
    },
    unsupportedWin,
  )
  assert.equal(unsupportedCtrl.start(), false)
  assert.match(unsupportedError, /not supported/i)

  let createdInstance: SpeechRecognitionInstanceLike | null = null
  const registerMock = (instance: SpeechRecognitionInstanceLike) => {
    createdInstance = instance
  }
  class MockRecognition implements SpeechRecognitionInstanceLike {
    lang = 'en-US'
    continuous = false
    interimResults = true
    onstart: (() => void) | null = null
    onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0?: { transcript: string } }> }) => void) | null = null
    onerror: ((e: { error: string }) => void) | null = null
    onend: (() => void) | null = null
    constructor() {
      registerMock(this)
    }
    start() {
      this.onstart?.()
    }
    stop() {
      this.onend?.()
    }
  }

  const spoken: string[] = []
  let cancelled = 0
  class MockUtterance {
    text: string
    voice: SpeechSynthesisVoice | null = null
    onstart: (() => void) | null = null
    onend: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(text = '') {
      this.text = text
    }
  }

  const mockWin: BrowserSpeechWindow = {
    webkitSpeechRecognition: MockRecognition,
    SpeechSynthesisUtterance: MockUtterance as unknown as new (text?: string) => SpeechSynthesisUtterance,
    speechSynthesis: {
      speak: (u) => {
        spoken.push((u as unknown as MockUtterance).text)
        ;(u as unknown as MockUtterance).onstart?.()
        ;(u as unknown as MockUtterance).onend?.()
      },
      cancel: () => {
        cancelled += 1
      },
      getVoices: () => [],
    },
  }

  assert.equal(isSpeechRecognitionSupported(mockWin), true)
  assert.equal(isSpeechSynthesisSupported(mockWin), true)

  let listening = false
  let transcript = ''
  let lastError = ''
  const ctrl = createVoiceRecognizer(
    {
      onListeningChange: (v) => {
        listening = v
      },
      onTranscript: (t) => {
        transcript = t
      },
      onError: (e) => {
        lastError = e
      },
    },
    mockWin,
  )

  assert.equal(ctrl.start(), true)
  assert.equal(listening, true)
  createdInstance!.onresult?.({
    resultIndex: 0,
    results: [{ isFinal: true, 0: { transcript: 'What is the current score?' } }],
  })
  assert.equal(transcript, 'What is the current score?')

  createdInstance!.onerror?.({ error: 'not-allowed' })
  assert.equal(listening, false)
  assert.match(lastError, /permission was denied/i)

  const okSpeak = speakAnswerText('India is 88 for 2.', {}, mockWin)
  assert.equal(okSpeak, true)
  assert.deepEqual(spoken, ['India is 88 for 2.'])
  stopSpeakingAnswer(mockWin)
  assert.ok(cancelled >= 2)
})
