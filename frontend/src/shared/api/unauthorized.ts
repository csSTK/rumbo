type Handler = (path: string) => void

let handler: Handler | null = null

/** Paths whose 401 is not a lost session: sign-in calls, and the public share and invite links (anonymous by design; the join page handles its own 401). */
function isExempt(path: string): boolean {
  return path.startsWith('/auth/') || path.startsWith('/shared/') || path.startsWith('/join/')
}

/** Registers the app's reaction to a 401 (one at a time); returns the unregister function. */
export function onUnauthorized(next: Handler): () => void {
  handler = next
  return () => {
    if (handler === next) handler = null
  }
}

/** Called by every API caller on a 401 response; `path` is the API path without the /api prefix. */
export function reportUnauthorized(path: string): void {
  if (handler && !isExempt(path)) handler(path)
}
