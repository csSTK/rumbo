const KEY = 'rumbo.returnTo'
/** A remembered path older than this is dropped (the sign-in detour should take minutes). */
const MAX_AGE_MS = 30 * 60 * 1000
/**
 * Same-origin app paths only: one leading slash, then plain path segments. No scheme, no `//`
 * (protocol-relative), no backslash, no query/hash, no dot segments, so this can never become an
 * open redirect.
 */
const APP_PATH = /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/
/** Never a target: the sign-in screen itself (would loop). */
const EXCLUDED = new Set(['/login'])

/**
 * Search params that survive the sign-in detour, per route (matched on the path), each with a
 * validator for its value. Anything else is dropped, so the remembered target stays a same-origin
 * path plus known, harmless params.
 */
const SEARCH_ALLOWLIST: { path: RegExp; params: Record<string, (value: string) => boolean> }[] = [
  {
    path: /^\/trips\/[A-Za-z0-9_-]+$/,
    params: {
      overview: (v) => v === 'true',
      view: (v) => v === 'map',
      // A day id (UUID): plain id characters only, so it can never carry `&`, `#`, `/` or `%`.
      day: (v) => /^[A-Za-z0-9_-]{1,64}$/.test(v),
    },
  },
]

export type ReturnTarget = { path: string; search: Record<string, string> }

/** Keeps only the allowlisted, valid search params of `path` (from an object of values). */
export function sanitizeReturnSearch(path: string, search: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof search !== 'object' || search === null) return out
  const rule = SEARCH_ALLOWLIST.find((r) => r.path.test(path))
  if (!rule) return out
  for (const [key, valid] of Object.entries(rule.params)) {
    const raw = (search as Record<string, unknown>)[key]
    const value = typeof raw === 'boolean' || typeof raw === 'string' ? String(raw) : null
    if (value !== null && valid(value)) out[key] = value
  }
  return out
}

export function isSafeReturnPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 512 && APP_PATH.test(path) && !EXCLUDED.has(path)
}

/**
 * Remembers where the visitor was going across the sign-in detour. Stored in localStorage so it
 * survives the emailed magic link opening in a new tab (which lands on `/`).
 */
export function rememberReturnTo(path: string, search?: unknown): void {
  try {
    if (isSafeReturnPath(path) && path !== '/') {
      const kept = sanitizeReturnSearch(path, search)
      localStorage.setItem(KEY, JSON.stringify({ path, search: kept, at: Date.now() }))
    }
  } catch {
    // Storage blocked: the visitor lands on the trip list instead.
  }
}

/** The remembered path with its allowlisted search params, once; null when none, expired or unsafe. */
export function takeReturnTo(): ReturnTarget | null {
  try {
    const raw = localStorage.getItem(KEY)
    localStorage.removeItem(KEY)
    if (raw === null) return null
    const stored: unknown = JSON.parse(raw)
    if (typeof stored !== 'object' || stored === null) return null
    const { path, search, at } = stored as { path?: unknown; search?: unknown; at?: unknown }
    if (typeof at !== 'number' || Date.now() - at > MAX_AGE_MS) return null
    // Re-validated on the way out: the stored value is never trusted.
    return isSafeReturnPath(path) ? { path, search: sanitizeReturnSearch(path, search) } : null
  } catch {
    return null
  }
}
