import { isNative, isShellOrigin } from './platform'

/**
 * The notification's `url` when it is a same-app relative path (one leading '/', no scheme, no '//', no backslash,
 * no userinfo, no control characters), else null. Mirrors the server's `safe_path`.
 */
export function safeAppPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 512) return null
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null
  // Dot segments and encoded dots, slashes or backslashes can normalize into a protocol-relative path.
  if (/%2e|%2f|%5c/i.test(raw) || raw.split(/[?#]/)[0].split('/').some((part) => part === '.' || part === '..')) return null
  try {
    const url = new URL(raw, 'https://app.invalid')
    if (url.origin !== 'https://app.invalid' || url.username || url.password) return null
    const path = `${url.pathname}${url.search}${url.hash}`
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null
    return path
  } catch {
    return null
  }
}

let started = false

/**
 * Native app only: opens the trip screen a tapped push notification points at, through `navigate` (the router). Start
 * it before the router renders: the plugin keeps a cold-start tap until a listener exists, and each notification is
 * handled once. Never throws.
 */
export async function startPushTap(navigate: (path: string) => void): Promise<void> {
  if (!isNative() || isShellOrigin() || started) return
  started = true
  const handled = new Set<string>()
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications')
    await PushNotifications.addListener('pushNotificationActionPerformed', (event) => {
      const notification = event.notification
      const id = notification?.id
      if (id) {
        if (handled.has(id)) return
        handled.add(id)
      }
      const path = safeAppPath((notification?.data as { url?: unknown } | undefined)?.url)
      if (path) navigate(path)
    })
  } catch {
    started = false
  }
}
