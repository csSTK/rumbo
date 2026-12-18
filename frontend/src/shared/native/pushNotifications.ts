import {
  registerNativeSubscription,
  removeNativeSubscription,
  type NativePlatform,
} from '../../features/notifications/api'
import { isNative } from './platform'

// Native push (FCM on Android, APNs on iOS) through @capacitor/push-notifications and Preferences, both imported
// dynamically so the web bundle never loads them. The device token and the "switch on" flag live in Preferences:
// the token is needed to unregister it later (the plugin cannot read it back).

/** Preferences key of the local "notifications on for this device" flag ("1" while on). */
export const ENABLED_KEY = 'rumbo.push.enabled'
/** Preferences key of the device token last sent to the server. */
export const TOKEN_KEY = 'rumbo.push.token'
/** How long to wait for the OS to hand out a token. */
export const TOKEN_TIMEOUT_MS = 15_000

/** Longest sign-out waits for the token DELETE: an offline or hanging request must not hold up the logout. */
export const SIGN_OUT_TIMEOUT_MS = 3000

export type NativePermission = 'granted' | 'denied' | 'prompt'

async function plugin() {
  return (await import('@capacitor/push-notifications')).PushNotifications
}

async function preferences() {
  return (await import('@capacitor/preferences')).Preferences
}

function toPermission(receive: string): NativePermission {
  return receive === 'granted' ? 'granted' : receive === 'denied' ? 'denied' : 'prompt'
}

/** The OS permission and the local switch flag. */
export async function nativePushState(): Promise<{ permission: NativePermission; enabled: boolean }> {
  const [push, prefs] = await Promise.all([plugin(), preferences()])
  const [{ receive }, { value }] = await Promise.all([push.checkPermissions(), prefs.get({ key: ENABLED_KEY })])
  return { permission: toPermission(receive), enabled: value === '1' }
}

/** Asks the OS for a token. The listeners are added before `register()` so the answer cannot be missed. */
async function fetchToken(): Promise<string> {
  const push = await plugin()
  const handles: Array<{ remove(): Promise<void> }> = []
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    let settle!: { resolve: (token: string) => void; reject: (error: Error) => void }
    const token = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject }
    })
    handles.push(await push.addListener('registration', (t) => settle.resolve(t.value)))
    handles.push(await push.addListener('registrationError', (e) => settle.reject(new Error(e.error))))
    timer = setTimeout(() => settle.reject(new Error('push registration timed out')), TOKEN_TIMEOUT_MS)
    await push.register()
    return await token
  } finally {
    clearTimeout(timer)
    await Promise.all(handles.map((h) => h.remove().catch(() => undefined)))
  }
}

/** Gets the token and sends it to the server (the server stores it once per token). */
async function registerToken(platform: NativePlatform): Promise<void> {
  const prefs = await preferences()
  const token = await fetchToken()
  const { value: previous } = await prefs.get({ key: TOKEN_KEY })
  await registerNativeSubscription({ platform, token })
  await prefs.set({ key: TOKEN_KEY, value: token })
  await prefs.set({ key: ENABLED_KEY, value: '1' })
  // The OS rotated the token: the old one would only collect failed deliveries.
  if (previous && previous !== token) await removeNativeSubscription(previous).catch(() => undefined)
}

/**
 * Turns notifications on for this device: asks for the permission (Android 13+ and iOS) and registers only once it
 * is granted. 'denied' posts nothing. Throws when the OS or the server fails.
 */
export async function enableNativePush(platform: NativePlatform): Promise<'enabled' | 'denied'> {
  const push = await plugin()
  let permission = toPermission((await push.checkPermissions()).receive)
  if (permission === 'prompt') permission = toPermission((await push.requestPermissions()).receive)
  if (permission !== 'granted') return 'denied'
  try {
    await registerToken(platform)
  } catch (error) {
    await push.unregister().catch(() => undefined)
    throw error
  }
  return 'enabled'
}

async function clearLocal(): Promise<void> {
  const [push, prefs] = await Promise.all([plugin(), preferences()])
  await push.unregister().catch(() => undefined)
  await prefs.remove({ key: TOKEN_KEY }).catch(() => undefined)
  await prefs.remove({ key: ENABLED_KEY }).catch(() => undefined)
}

/** Turns notifications off: deletes the token on the server first (throws when that fails, the switch stays on), then clears it here. */
export async function disableNativePush(): Promise<void> {
  const prefs = await preferences()
  const { value: token } = await prefs.get({ key: TOKEN_KEY })
  if (token) await removeNativeSubscription(token)
  await clearLocal()
}

/**
 * On each launch while the switch is on and the permission is still granted: registers again, so a token the OS
 * rotated reaches the server. Never throws. Call only while signed in.
 */
export async function resumeNativePush(platform: NativePlatform): Promise<void> {
  if (!isNative()) return
  try {
    const { permission, enabled } = await nativePushState()
    if (enabled && permission === 'granted') await registerToken(platform)
  } catch {
    // offline or server trouble: the next launch tries again
  }
}

/**
 * Sign-out: best-effort DELETE of this device's token while the session still exists, then clears the plugin and
 * the flag. The server-side session cascade is the guarantee, so failures are ignored.
 */
export async function signOutNativePush(): Promise<void> {
  if (!isNative()) return
  try {
    const prefs = await preferences()
    const { value: token } = await prefs.get({ key: TOKEN_KEY })
    if (token) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, SIGN_OUT_TIMEOUT_MS)))
      await Promise.race([removeNativeSubscription(token).then(() => undefined, () => undefined), limit])
      clearTimeout(timer)
    }
    await clearLocal()
  } catch {
    // nothing to clean up when the plugin is unavailable
  }
}

/** The session is already gone (401): unregisters with the OS and clears the flag, with no request to the server. */
export async function dropNativePushLocal(): Promise<void> {
  if (!isNative()) return
  await clearLocal().catch(() => undefined)
}
