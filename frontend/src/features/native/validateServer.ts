import { getShellInfo, nativeGet, type ShellInfo } from '../../shared/native/shellInfo'

export type ServerError =
  | 'empty'
  | 'invalid'
  | 'scheme'
  | 'insecure'
  | 'credentials'
  | 'path'
  | 'query'
  | 'domain_not_allowed'
  | 'no_server_domains'
  | 'unreachable'
  | 'unhealthy'
  | 'not_rumbo'

export type ServerCheck = { ok: true; origin: string } | { ok: false; error: ServerError }

export const PROBE_TIMEOUT_MS = 8000

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
const OTHER_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?:\/|$))/i // javascript:, data:, mailto: ... but not host:8080

/**
 * Pure syntax and policy check of what was typed, before any request: the same rules as the native shell
 * (ServerOrigin.java / ServerOrigin in CapacitorView.swift): https, or http only in debug builds for localhost
 * (and 10.0.2.2 on Android); no credentials, path, query or fragment.
 */
export function parseServerInput(input: string, info: ShellInfo): ServerCheck {
  const typed = input.trim()
  if (!typed) return { ok: false, error: 'empty' }
  if (/[\s\\\u0000-\u001f\u007f-\uffff]/.test(typed)) return { ok: false, error: 'invalid' }
  if (!HAS_SCHEME.test(typed) && OTHER_SCHEME.test(typed)) return { ok: false, error: 'scheme' }
  // `//host` and `https:///path` would parse as a host in WHATWG URL; the native check sees an empty host.
  if (typed.startsWith('/') || /^[a-z][a-z0-9+.-]*:\/\/[/\\]/i.test(typed)) return { ok: false, error: 'invalid' }
  let url: URL
  try {
    url = new URL(HAS_SCHEME.test(typed) ? typed : `https://${typed}`)
  } catch {
    return { ok: false, error: 'invalid' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'scheme' }
  if (url.username || url.password) return { ok: false, error: 'credentials' }
  if (url.search || url.hash || typed.includes('?') || typed.includes('#')) return { ok: false, error: 'query' }
  if (url.pathname !== '/') return { ok: false, error: 'path' }
  const host = url.hostname
  if (!host || !/^[a-z0-9.-]+$/.test(host)) return { ok: false, error: 'invalid' }
  if (url.port === '0') return { ok: false, error: 'invalid' }
  // https://localhost without a port is the bundled app's own origin, not a server.
  if (url.protocol === 'https:' && host === 'localhost' && url.port === '') return { ok: false, error: 'invalid' }
  if (url.protocol === 'http:') {
    const cleartextHosts = info.platform === 'ios' ? ['localhost'] : ['localhost', '10.0.2.2']
    if (!info.debuggable || !cleartextHosts.includes(host)) return { ok: false, error: 'insecure' }
  }
  // iOS builds connect only to the domains compiled in (RUMBO_IOS_SERVER_DOMAINS); none configured means none allowed.
  if (info.platform === 'ios') {
    if (info.allowedDomains.length === 0) return { ok: false, error: 'no_server_domains' }
    if (!hostAllowed(host, info.allowedDomains)) return { ok: false, error: 'domain_not_allowed' }
  }
  return { ok: true, origin: url.origin }
}

function hostAllowed(host: string, allowed: string[]): boolean {
  return allowed.some((entry) => (entry.startsWith('*.') ? host.endsWith(entry.slice(1)) : host === entry))
}

/** A Rumbo /api/health body: `{status, database}` strings (status "ok", or "degraded" with a 503). */
function healthKind(response: { status: number; data: unknown }): 'ok' | 'degraded' | null {
  const data = response.data
  if (typeof data !== 'object' || data === null) return null
  const { status, database } = data as { status?: unknown; database?: unknown }
  if (typeof status !== 'string' || typeof database !== 'string') return null
  if (response.status === 200 && status === 'ok') return 'ok'
  if (response.status === 503 && status === 'degraded') return 'degraded'
  return null
}

/**
 * Checks what the user typed and asks the server's /api/health through the native HTTP layer (the bundled origin
 * has no CORS access). Accepts only a Rumbo health response; the result carries the origin to store.
 */
export async function validateServer(input: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<ServerCheck> {
  const parsed = parseServerInput(input, await getShellInfo())
  if (!parsed.ok) return parsed
  let response
  try {
    response = await nativeGet(`${parsed.origin}/api/health`, timeoutMs)
  } catch {
    return { ok: false, error: 'unreachable' }
  }
  const kind = healthKind(response)
  if (kind === 'ok') return parsed
  if (kind === 'degraded') return { ok: false, error: 'unhealthy' }
  return { ok: false, error: 'not_rumbo' }
}
