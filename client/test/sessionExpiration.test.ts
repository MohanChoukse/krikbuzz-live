import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError, apiRequest } from '../src/lib/api.ts'

test('a 401 response dispatches the event that clears the authenticated session', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const eventTarget = new EventTarget()
  let receivedEvent = false
  eventTarget.addEventListener('krikbuzz:unauthorized', () => { receivedEvent = true })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: eventTarget })
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Session expired.' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })

  try {
    await assert.rejects(apiRequest('/admin/ai/metrics'), (error: unknown) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.status, 401)
      return true
    })
    assert.equal(receivedEvent, true)
  } finally {
    globalThis.fetch = originalFetch
    if (originalWindow === undefined) delete (globalThis as { window?: Window }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow })
  }
})
