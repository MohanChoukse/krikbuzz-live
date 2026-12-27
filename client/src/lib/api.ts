export class ApiError extends Error {
  readonly status: number

  constructor(
    message: string,
    status: number,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

const apiBaseUrl = (
  import.meta.env?.VITE_API_URL || 'http://localhost:5000/api'
).replace(/\/$/, '')
const API_TIMEOUT_MS = 20_000
let sessionToken: string | null = null

export function setSessionToken(token: string | null): void {
  sessionToken = token
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers)
  if (sessionToken) headers.set('Authorization', `Bearer ${sessionToken}`)
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS)
  const callerSignal = options.signal
  const abortFromCaller = () => controller.abort(callerSignal?.reason)
  if (callerSignal?.aborted) abortFromCaller()
  else callerSignal?.addEventListener('abort', abortFromCaller, { once: true })

  let response: Response
  let body: { message?: string } | null
  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      ...options,
      credentials: 'include',
      headers,
      signal: controller.signal,
    })
    try {
      body = (await response.json()) as { message?: string } | null
    } catch (caught) {
      if (controller.signal.aborted) throw caught
      body = null
    }
  } catch (caught) {
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw new ApiError('The request timed out. Check your connection and try again.', 504)
    }
    throw caught
  } finally {
    clearTimeout(timeout)
    callerSignal?.removeEventListener('abort', abortFromCaller)
  }

  if (!response.ok) {
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('krikbuzz:unauthorized'))
    }
    throw new ApiError(
      body?.message || 'The request could not be completed.',
      response.status,
    )
  }

  return body as T
}
