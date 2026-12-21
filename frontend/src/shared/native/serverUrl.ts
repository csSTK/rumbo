// The Rumbo server the app shell points its WebView at. Stored with Capacitor Preferences; the native start code
// (MainActivity.java, CapacitorView.swift) reads the same key before the bridge loads. Capacitor is imported
// dynamically so the web bundle does not load it.

const KEY = 'rumbo.serverUrl'
const CLEARTEXT_HOSTS = new Set(['localhost', '10.0.2.2'])

/** The origin of an acceptable server address, else null: https, or http for the emulator host and localhost. */
function normalize(value: string): string | null {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  const ok = url.protocol === 'https:' || (url.protocol === 'http:' && CLEARTEXT_HOSTS.has(url.hostname))
  // https://localhost (no port) is the bundled app's own origin, never a server.
  const bundled = url.protocol === 'https:' && url.hostname === 'localhost' && url.port === ''
  return ok && url.hostname && !bundled ? url.origin : null
}

// Returns a holder, never the plugin: a Capacitor plugin is a Proxy without a working `then`, so a promise resolved
// with it never settles.
async function preferences() {
  return { prefs: (await import('@capacitor/preferences')).Preferences }
}

/** The stored server origin, or null when none is stored (the bundled app starts). */
export async function getServerUrl(): Promise<string | null> {
  const { prefs } = await preferences()
  const { value } = await prefs.get({ key: KEY })
  return value ? normalize(value) : null
}

/** Reloads the WebView on the stored start URL (the stored server, or the bundled app when none). */
export async function restartShell(): Promise<void> {
  const { registerPlugin } = await import('@capacitor/core')
  await registerPlugin<{ restart(): Promise<void> }>('RumboShell').restart()
}

/** Stores the server (its origin only) and restarts the WebView on it. Throws on an unacceptable address. */
export async function setServerUrl(value: string): Promise<void> {
  const origin = normalize(value)
  if (!origin) throw new Error('invalid_server_url')
  const { prefs } = await preferences()
  await prefs.set({ key: KEY, value: origin })
  await restartShell()
}

/** Forgets the server and restarts the WebView on the bundled app. */
export async function clearServerUrl(): Promise<void> {
  const { prefs } = await preferences()
  await prefs.remove({ key: KEY })
  await restartShell()
}
