const CACHE_VERSION = 'v1'
const SHELL_CACHE = `krikbuzz-shell-${CACHE_VERSION}`
const STATIC_CACHE = `krikbuzz-static-${CACHE_VERSION}`
const PUBLIC_API_CACHE = `krikbuzz-public-api-${CACHE_VERSION}`

const SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
]

function isPrivateOrMutationApi(url, method) {
  if (method !== 'GET') return true
  const path = url.pathname
  if (
    path.startsWith('/api/auth') ||
    path.startsWith('/api/admin') ||
    path.startsWith('/api/notifications') ||
    /^\/api\/matches\/[^/]+\/predictions\/me\/?$/.test(path) ||
    /^\/api\/matches\/[^/]+\/ask\/?$/.test(path) ||
    /^\/api\/matches\/[^/]+\/chat\/?$/.test(path)
  ) {
    return true
  }
  return false
}

function isPublicMatchApi(url, method) {
  if (method !== 'GET') return false
  const path = url.pathname
  return (
    path === '/api/health' ||
    path === '/api/ai/status' ||
    path === '/api/matches' ||
    /^\/api\/matches\/[^/]+$/.test(path) ||
    /^\/api\/matches\/[^/]+\/(balls|commentary|leaderboard|summaries)$/.test(path)
  )
}

function isStaticAsset(url, destination) {
  if (
    destination === 'style' ||
    destination === 'script' ||
    destination === 'image' ||
    destination === 'font'
  ) {
    return true
  }
  return /\.(js|css|png|svg|ico|woff2?|webmanifest)$/i.test(url.pathname)
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS)),
  )
})

self.addEventListener('activate', (event) => {
  const allowed = new Set([SHELL_CACHE, STATIC_CACHE, PUBLIC_API_CACHE])
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('krikbuzz-') && !allowed.has(key))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return
  }

  if (url.pathname.startsWith('/ws')) {
    return
  }

  // Never cache auth, admin, notifications, mutations, or private user data.
  if (isPrivateOrMutationApi(url, request.method)) {
    return
  }

  // Public match APIs: Network First with safe cached fallback.
  if (isPublicMatchApi(url, request.method)) {
    if (request.headers.get('authorization')) {
      return
    }
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.status === 200) {
            const copy = response.clone()
            void caches
              .open(PUBLIC_API_CACHE)
              .then((cache) => cache.put(request, copy))
          }
          return response
        })
        .catch(async () => {
          const cached = await caches.match(request)
          if (cached) return cached
          return new Response(
            JSON.stringify({
              success: false,
              offline: true,
              message: 'Offline and no cached match data available.',
            }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }),
    )
    return
  }

  // App shell navigation: Network First with cached shell fallback.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone()
            void caches
              .open(SHELL_CACHE)
              .then((cache) => cache.put('/index.html', copy))
          }
          return response
        })
        .catch(async () => {
          const cached =
            (await caches.match('/index.html')) || (await caches.match('/'))
          return (
            cached ||
            new Response('Offline - Krikbuzz Live shell unavailable', {
              status: 503,
              headers: { 'Content-Type': 'text/plain' },
            })
          )
        }),
    )
    return
  }

  // Static assets: Cache First.
  if (url.origin === self.location.origin && isStaticAsset(url, request.destination)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached
        return fetch(request).then((response) => {
          if (response && response.ok && response.status === 200) {
            const copy = response.clone()
            void caches
              .open(STATIC_CACHE)
              .then((cache) => cache.put(request, copy))
          }
          return response
        })
      }),
    )
  }
})

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Krikbuzz Live',
    body: 'New match update available.',
    url: '/matches/demo',
    tag: 'krikbuzz-match-update',
  }

  if (event.data) {
    try {
      const parsed = event.data.json()
      payload = {
        title: parsed.title || payload.title,
        body: parsed.body || payload.body,
        url: parsed.url || payload.url,
        tag: parsed.tag || payload.tag,
      }
    } catch {
      const text = event.data.text()
      if (text) payload.body = text
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: payload.tag,
      data: { url: payload.url },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const targetUrl =
    (event.notification.data && event.notification.data.url) || '/matches/demo'

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        const absoluteTarget = new URL(targetUrl, self.location.origin).href
        for (const client of clientList) {
          if (client.url === absoluteTarget && 'focus' in client) {
            return client.focus()
          }
        }
        if (clientList.length > 0 && 'navigate' in clientList[0] && 'focus' in clientList[0]) {
          return clientList[0].navigate(absoluteTarget).then((c) => c?.focus())
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(absoluteTarget)
        }
        return undefined
      }),
  )
})
