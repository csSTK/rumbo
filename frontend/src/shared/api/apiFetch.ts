import { readCsrfToken } from './csrf'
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

/**
 * Builds the request headers for /api calls: JSON Content-Type for bodies (FormData keeps the
 * browser's multipart Content-Type), and the CSRF token on non-GET requests.
 */
function requestHeaders(init: RequestInit): Headers {
  const headers = new Headers(init.headers)
  // FormData gets its multipart Content-Type (with boundary) from the browser.
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (!SAFE_METHODS.has((init.method ?? 'GET').toUpperCase())) {
    const csrf = readCsrfToken()
    if (csrf !== null && !headers.has('X-CSRF-Token')) headers.set('X-CSRF-Token', csrf)
  }
  return headers
}

/**
 * The ApiError for a non-2xx /api response. Reports a 401 to the unauthorized handler and parses
 * the body when it is JSON. Shared by apiFetch, apiFetchBytes and the streaming and blob callers
 * that cannot go through apiFetch. `path` is the API path without the /api prefix. `fallbackMessage`
 * replaces the status text when the body carries no message.
 */
export async function apiErrorFromResponse(
  response: Response,
  path: string,
  fallbackMessage?: string,
): Promise<ApiError> {
  if (response.status === 401) reportUnauthorized(path)
  const body: unknown = await response.json().catch(() => null)
  if (response.status === 503 && isDegradedHealthBody(body)) {
    return new ApiError(
      503,
      { code: 'degraded', message: `Service degraded (database: ${body.database})` },
      body,
    )
  }
  return new ApiError(
    response.status,
    isApiErrorBody(body)
      ? body
      : { code: 'unknown_error', message: fallbackMessage ?? (response.statusText || 'Request failed') },
    body,
  )
}

/**
 * Fetch wrapper for the backend: prefixes /api, parses JSON, throws ApiError on non-2xx.
 * Non-GET requests carry the CSRF token from the rumbo_csrf (or __Host-rumbo_csrf) cookie in X-CSRF-Token.
 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    credentials: 'include',
    ...init,
    headers: requestHeaders(init),
  })
  if (!response.ok) throw await apiErrorFromResponse(response, path)
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

/** Like apiFetch for binary responses (a file download): the same CSRF and error handling, returns the bytes. */
export async function apiFetchBytes(path: string, init: RequestInit = {}): Promise<ArrayBuffer> {
  const response = await fetch(`/api${path}`, {
    credentials: 'include',
    ...init,
    headers: requestHeaders(init),
  })
  if (!response.ok) throw await apiErrorFromResponse(response, path)
  return response.arrayBuffer()
}
