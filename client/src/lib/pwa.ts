import type { MatchDetails } from '../types/match'

export type CacheStrategy = 'network-only' | 'network-first' | 'cache-first'

export interface OfflineMatchSnapshot {
  match: MatchDetails
  savedAt: string
}

const OFFLINE_MATCH_KEY_PREFIX = 'krikbuzz_offline_match:'

export function classifyCacheStrategy(
  pathname: string,
  method = 'GET',
): CacheStrategy {
  const upperMethod = method.toUpperCase()
  if (upperMethod !== 'GET') {
    return 'network-only'
  }
  if (
    pathname.startsWith('/api/auth') ||
    pathname.startsWith('/api/admin') ||
    pathname.startsWith('/api/notifications') ||
    /^\/api\/matches\/[^/]+\/predictions\/me\/?$/.test(pathname) ||
    /^\/api\/matches\/[^/]+\/ask\/?$/.test(pathname) ||
    /^\/api\/matches\/[^/]+\/chat\/?$/.test(pathname)
  ) {
    return 'network-only'
  }
  if (
    pathname === '/api/health' ||
    pathname === '/api/ai/status' ||
    pathname === '/api/matches' ||
    /^\/api\/matches\/[^/]+$/.test(pathname) ||
    /^\/api\/matches\/[^/]+\/(balls|commentary|leaderboard|summaries)$/.test(
      pathname,
    )
  ) {
    return 'network-first'
  }
  return 'cache-first'
}

export function saveOfflineMatchSnapshot(
  matchId: string,
  match: MatchDetails,
): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return
  }
  try {
    const payload: OfflineMatchSnapshot = {
      match,
      savedAt: new Date().toISOString(),
    }
    window.localStorage.setItem(
      `${OFFLINE_MATCH_KEY_PREFIX}${matchId}`,
      JSON.stringify(payload),
    )
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function loadOfflineMatchSnapshot(
  matchId: string,
): OfflineMatchSnapshot | null {
  if (typeof window === 'undefined' || !window.localStorage) {
    return null
  }
  try {
    const raw = window.localStorage.getItem(
      `${OFFLINE_MATCH_KEY_PREFIX}${matchId}`,
    )
    if (!raw) return null
    const parsed = JSON.parse(raw) as OfflineMatchSnapshot
    if (!parsed?.match || !parsed?.savedAt) return null
    return parsed
  } catch {
    return null
  }
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false
  const nav = window.navigator as Navigator & { standalone?: boolean }
  if (nav.standalone === true) return true
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(display-mode: standalone)').matches
  }
  return false
}

export interface RegisterSwCallbacks {
  onUpdateAvailable?: (registration: ServiceWorkerRegistration) => void
  onError?: () => void
}

export async function registerAppServiceWorker(
  callbacks: RegisterSwCallbacks = {},
): Promise<ServiceWorkerRegistration | null> {
  if (
    typeof window === 'undefined' ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    callbacks.onError?.()
    return null
  }

  try {
    const registration = await navigator.serviceWorker.register('/sw.js', {
      scope: '/',
    })

    if (registration.waiting && navigator.serviceWorker.controller) {
      callbacks.onUpdateAvailable?.(registration)
    }

    registration.addEventListener('updatefound', () => {
      const installing = registration.installing
      if (!installing) return
      installing.addEventListener('statechange', () => {
        if (
          installing.state === 'installed' &&
          navigator.serviceWorker.controller
        ) {
          callbacks.onUpdateAvailable?.(registration)
        }
      })
    })

    return registration
  } catch {
    callbacks.onError?.()
    return null
  }
}

export function applyServiceWorkerUpdate(
  registration: ServiceWorkerRegistration | null,
): void {
  if (!registration?.waiting || typeof navigator === 'undefined') {
    return
  }

  let reloaded = false
  navigator.serviceWorker?.addEventListener('controllerchange', () => {
    if (reloaded) return
    reloaded = true
    window.location.reload()
  })

  registration.waiting.postMessage({ type: 'SKIP_WAITING' })
}
