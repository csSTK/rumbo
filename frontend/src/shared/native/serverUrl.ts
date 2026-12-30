// The Rumbo server the app shell points its WebView at. The native shell stores it (RumboShell.setServer, accepted
// only from the bundled app) and its start code reads it before the bridge loads. Capacitor is imported dynamically
// so the web bundle does not load it.
import { rumboShell } from './rumboShell'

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

/** The stored server origin, or null when none is stored (the bundled app starts). */
export async function getServerUrl(): Promise<string | null> {
  const { shell } = await rumboShell()
  const { value } = await shell.server()
  return value ? normalize(value) : null
}

/** Reloads the WebView on the stored start URL (the stored server, or the bundled app when none). */
export async function restartShell(): Promise<void> {
  const { shell } = await rumboShell()
  await shell.restart()
}

/**
 * Stores the server (its origin only) and restarts the WebView on it; the native side restarts itself and refuses
 * unless the caller is the bundled app. Throws on an unacceptable address.
 */
export async function setServerUrl(value: string): Promise<void> {
  const origin = normalize(value)
  if (!origin) throw new Error('invalid_server_url')
  const { shell } = await rumboShell()
  await shell.setServer({ url: origin })
}

/** Forgets the server and restarts the WebView on the bundled app. */
export async function clearServerUrl(): Promise<void> {
  const { shell } = await rumboShell()
  await shell.clearServer()
}
