import { reportUnauthorized } from './unauthorized'

export interface ApiErrorBody {
  code: string
  message: string
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  /** The parsed response body (null when not JSON), for errors that carry more than {code, message}. */
  readonly body: unknown

  constructor(status: number, shape: ApiErrorBody, body: unknown = shape) {
    super(shape.message)
    this.name = 'ApiError'
    this.status = status
    this.code = shape.code
    this.body = body
  }
}

function isApiErrorBody(value: unknown): value is ApiErrorBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ApiErrorBody).code === 'string' &&
    typeof (value as ApiErrorBody).message === 'string'
  )
}

/**
 * GET /api/health keeps its own body, not the {code, message} error shape:
 * {status: 'ok' | 'degraded', database: 'ok' | 'unavailable'}, with HTTP 503 when degraded.
 * apiFetch surfaces that 503 as ApiError code 'degraded' (not 'unknown_error').
 */
function isDegradedHealthBody(value: unknown): value is { status: 'degraded'; database: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { status?: unknown }).status === 'degraded' &&
    typeof (value as { database?: unknown }).database === 'string'
  )
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function readCookie(name: string): string | null {
  const prefix = `${name}=`
  for (const part of document.cookie.split('; ')) {
    if (part.startsWith(prefix)) return decodeURIComponent(part.slice(prefix.length))
  }
  return null
}

/**
 * Fetch wrapper for the backend: prefixes /api, parses JSON, throws ApiError on non-2xx.
 * Non-GET requests carry the CSRF token from the rumbo_csrf cookie in X-CSRF-Token.
 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  // FormData gets its multipart Content-Type (with boundary) from the browser.
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (!SAFE_METHODS.has((init.method ?? 'GET').toUpperCase())) {
    const csrf = readCookie('rumbo_csrf')
    if (csrf !== null && !headers.has('X-CSRF-Token')) headers.set('X-CSRF-Token', csrf)
  }
  const response = await fetch(`/api${path}`, { credentials: 'include', ...init, headers })

  if (!response.ok) {
    if (response.status === 401) reportUnauthorized(path)
    const body: unknown = await response.json().catch(() => null)
    if (response.status === 503 && isDegradedHealthBody(body)) {
      throw new ApiError(
        503,
        { code: 'degraded', message: `Service degraded (database: ${body.database})` },
        body,
      )
    }
    throw new ApiError(
      response.status,
      isApiErrorBody(body)
        ? body
        : { code: 'unknown_error', message: response.statusText || 'Request failed' },
      body,
    )
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}
