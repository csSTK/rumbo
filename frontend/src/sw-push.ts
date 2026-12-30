/**
 * Push and notification-click handling for the service worker (src/sw.ts). Kept free of module
 * side effects so it can be unit tested with a mocked worker scope.
 *
 * Payload contract (sent by the backend delivery job): {kind, title, body, url, tag?}. Title and body
 * arrive already rendered in the user's language, so they are used as given.
 */

export const FALLBACK_TITLE = 'Rumbo'
const ICON = '/icon-192.png'
// Android draws the badge as a mask (status bar), so it must be monochrome on transparent.
const BADGE = '/badge-96.png'

export interface PushPayload {
  kind: string
  title: string
  body: string
  url: string
  tag?: string
}

interface NotificationData {
  url: string
  kind?: string
}

export interface PushScope {
  location: { origin: string }
  registration: {
    showNotification(title: string, options?: NotificationOptions): Promise<void>
  }
  clients: {
    matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly WindowClientLike[]>
    openWindow(url: string): Promise<unknown>
  }
}

export interface WindowClientLike {
  url: string
  focus(): Promise<unknown>
  navigate?(url: string): Promise<unknown>
}

export interface PushEventLike {
  data: { json(): unknown } | null
  waitUntil(promise: Promise<unknown>): void
}

export interface NotificationClickEventLike {
  notification: { data?: unknown; close(): void }
  waitUntil(promise: Promise<unknown>): void
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Reads the payload defensively; anything unusable becomes an empty object. */
function readPayload(event: PushEventLike): Partial<Record<keyof PushPayload, unknown>> {
  try {
    const parsed: unknown = event.data?.json()
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * Only same-origin paths are followed. Returns an absolute same-origin URL, or null for anything
 * else (other origins, protocol-relative or scheme URLs, non-strings).
 */
export function safeTarget(url: unknown, origin: string): string | null {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//') || url.includes('\\')) return null
  try {
    const target = new URL(url, origin)
    return target.origin === origin ? target.href : null
  } catch {
    return null
  }
}

export function handlePush(event: PushEventLike, scope: PushScope): void {
  const payload = readPayload(event)
  const title = text(payload.title).trim() || FALLBACK_TITLE
  // The stored url stays a validated path; the click handler resolves it against the origin.
  const path = safeTarget(payload.url, scope.location.origin) === null ? '/' : text(payload.url)
  const data: NotificationData = { url: path, kind: text(payload.kind) }
  const options: NotificationOptions = {
    body: text(payload.body),
    icon: ICON,
    badge: BADGE,
    data,
    ...(text(payload.tag) ? { tag: text(payload.tag) } : {}),
  }
  event.waitUntil(scope.registration.showNotification(title, options))
}

export function handleNotificationClick(event: NotificationClickEventLike, scope: PushScope): void {
  event.notification.close()
  const stored = (event.notification.data as Partial<NotificationData> | undefined)?.url
  // The URL is re-validated here: it is the one place a link is followed.
  const target = safeTarget(stored, scope.location.origin) ?? new URL('/', scope.location.origin).href
  event.waitUntil(openOrFocus(target, scope))
}

async function openOrFocus(target: string, scope: PushScope): Promise<void> {
  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const existing = windows.find((w) => new URL(w.url).origin === scope.location.origin)
  if (existing) {
    if (existing.navigate) {
      try {
        await existing.navigate(target)
      } catch {
        // navigate() rejects for a page this worker does not control (no clients.claim()):
        // open the target in a window instead; if that fails too, at least focus the page.
        try {
          await scope.clients.openWindow(target)
          return
        } catch {
          /* fall through to focus */
        }
      }
    }
    await existing.focus()
    return
  }
  await scope.clients.openWindow(target)
}
