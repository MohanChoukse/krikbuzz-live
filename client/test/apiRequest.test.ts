import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError, apiRequest } from '../src/lib/api.ts'

test('API status errors preserve safe HTTP codes and messages for retry decisions', async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const status of [400, 403, 404, 409, 422, 429, 500]) {
      globalThis.fetch = async () => new Response(JSON.stringify({ message: `Request failed (${status}).` }), {
        status,
        headers: { 'content-type': 'application/json' },
      })
      await assert.rejects(apiRequest('/test'), (error: unknown) => {
        assert.ok(error instanceof ApiError)
        assert.equal(error.status, status)
        assert.equal(error.message, `Request failed (${status}).`)
        return true
      })
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('request timeout becomes a clear retryable API error', async () => {
  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((callback: TimerHandler) => originalSetTimeout(callback, 0)) as typeof setTimeout
  globalThis.fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  })
  try {
    await assert.rejects(apiRequest('/slow'), (error: unknown) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.status, 504)
      assert.match(error.message, /timed out/i)
      return true
    })
  } finally {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
  }
})
