// Platform checks for the Capacitor app shell. No Capacitor import here: the shell injects `window.Capacitor`, so the
// web bundle can ask whether it runs inside the app without loading any native code.

type CapacitorGlobal = { isNativePlatform?: () => boolean }

/** True inside the iOS/Android app (on the bundled origin and on the Rumbo server the WebView was pointed at). */
export function isNative(): boolean {
  if (typeof window === 'undefined') return false
  const capacitor = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor
  return capacitor?.isNativePlatform?.() === true
}

/**
 * True on the bundled local origin (https://localhost on Android, capacitor://localhost on iOS), where no Rumbo
 * server is involved: the first-run screen runs here and no service worker is registered. False in browsers and on
 * the server origin, including a debug server such as http://localhost:8080.
 */
export function isShellOrigin(): boolean {
  const { hostname, protocol, port } = window.location
  return isNative() && hostname === 'localhost' && port === '' && (protocol === 'https:' || protocol === 'capacitor:')
}

/** The native platform the app runs on, or null in a browser. */
export function nativePlatform(): 'ios' | 'android' | null {
  if (!isNative()) return null
  const capacitor = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor
  const platform = capacitor?.getPlatform?.()
  return platform === 'ios' || platform === 'android' ? platform : null
}
