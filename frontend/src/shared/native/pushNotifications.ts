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

/** Longest the local clean-up after sign-out waits for the OS plugin: a plugin that never answers must not hold up the sign-out. */
export const LOCAL_CLEAR_TIMEOUT_MS = 3000

export type NativePermission = 'granted' | 'denied' | 'prompt'

// Both helpers return a holder object, never the plugin itself: a Capacitor plugin is a Proxy whose `then` is not
// implemented, so a promise resolved with it never settles (async return, Promise.all, .then(m => m.Plugin)).
async function plugin() {
  return { push: (await import('@capacitor/push-notifications')).PushNotifications }
}

async function preferences() {
  return { prefs: (await import('@capacitor/preferences')).Preferences }
}

function toPermission(receive: string): NativePermission {
  return receive === 'granted' ? 'granted' : receive === 'denied' ? 'denied' : 'prompt'
}

/** The OS permission and the local switch flag. */
export async function nativePushState(): Promise<{ permission: NativePermission; enabled: boolean }> {
  const [{ push }, { prefs }] = await Promise.all([plugin(), preferences()])
  const [{ receive }, { value }] = await Promise.all([push.checkPermissions(), prefs.get({ key: ENABLED_KEY })])
  return { permission: toPermission(receive), enabled: value === '1' }
}

/** Asks the OS for a token. The listeners are added before `register()` so the answer cannot be missed. */
async function fetchToken(): Promise<string> {
  const { push } = await plugin()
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
  const { prefs } = await preferences()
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
  const { push } = await plugin()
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

/**
 * Removes the flag and the token first, each on its own (one failing removal must not stop the other), then
 * unregisters with the OS as best effort. The order matters: an unregister that never answers must not leave the flag
 * on, or the next user of this device would be registered by resumeNativePush. Nothing after the unregister touches
 * the keys, so a late finish cannot wipe the state of a user who signed in and switched push on meanwhile. Limit: an
 * unregister that completes late can still drop an OS registration that user made in between; the next launch's
 * resumeNativePush registers again while their switch is on.
 */
async function clearLocal(): Promise<void> {
  // Preferences first and alone: a push plugin whose import fails or hangs must not keep the flag on.
  const { prefs } = await preferences()
  await Promise.allSettled([prefs.remove({ key: ENABLED_KEY }), prefs.remove({ key: TOKEN_KEY })])
  const { push } = await plugin()
  await push.unregister().catch(() => undefined)
}

/** Turns notifications off: deletes the token on the server first (throws when that fails, the switch stays on), then clears it here. */
export async function disableNativePush(): Promise<void> {
  const { prefs } = await preferences()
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
 * Local clean-up once the session has ended (sign-out, 401): the server row is bound to the session and removed by
 * its cascade, so no request is made. Clears the flag and the token, then unregisters with the OS; waits at most
 * LOCAL_CLEAR_TIMEOUT_MS for all of it.
 */
export async function dropNativePushLocal(): Promise<void> {
  if (!isNative()) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, LOCAL_CLEAR_TIMEOUT_MS)))
  await Promise.race([clearLocal().catch(() => undefined), limit])
  clearTimeout(timer)
}
