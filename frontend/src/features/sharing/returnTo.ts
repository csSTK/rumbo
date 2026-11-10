const KEY = 'rumbo.returnTo'
const SHARED_PATH = /^\/shared\/[A-Za-z0-9_-]+$/

/**
 * Remembers a shared page across the sign-in detour (also through the emailed magic link, which
 * lands on `/`). Only shared-page paths are kept, so this can never become an open redirect.
 */
export function rememberReturnTo(path: string): void {
  try {
    if (SHARED_PATH.test(path)) sessionStorage.setItem(KEY, path)
  } catch {
    // Storage blocked: the visitor lands on the trip list instead.
  }
}

/** The remembered path, once; null when none or not a shared-page path. */
export function takeReturnTo(): string | null {
  try {
    const path = sessionStorage.getItem(KEY)
    sessionStorage.removeItem(KEY)
    return path !== null && SHARED_PATH.test(path) ? path : null
  } catch {
    return null
  }
}
