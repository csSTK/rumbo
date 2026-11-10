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

export function isSafeReturnPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 512 && APP_PATH.test(path) && !EXCLUDED.has(path)
}

/**
 * Remembers where the visitor was going across the sign-in detour. Stored in localStorage so it
 * survives the emailed magic link opening in a new tab (which lands on `/`).
 */
export function rememberReturnTo(path: string): void {
  try {
    if (isSafeReturnPath(path) && path !== '/') {
      localStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() }))
    }
  } catch {
    // Storage blocked: the visitor lands on the trip list instead.
  }
}

/** The remembered path, once; null when none, expired or not a safe app path. */
export function takeReturnTo(): string | null {
  try {
    const raw = localStorage.getItem(KEY)
    localStorage.removeItem(KEY)
    if (raw === null) return null
    const stored: unknown = JSON.parse(raw)
    if (typeof stored !== 'object' || stored === null) return null
    const { path, at } = stored as { path?: unknown; at?: unknown }
    if (typeof at !== 'number' || Date.now() - at > MAX_AGE_MS) return null
    return isSafeReturnPath(path) ? path : null
  } catch {
    return null
  }
}
