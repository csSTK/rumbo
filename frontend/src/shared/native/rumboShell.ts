// The app shell's own native plugin (RumboShell.java, CapacitorView.swift). Every method has one fixed purpose: none
// takes a free key or store name, so a script on the server origin can only do what the app itself does.

export type RumboShellPlugin = {
  /** The stored server (null when none) as the native start code reads it. */
  server(): Promise<{ value: string | null }>
  /** Stores the server and restarts the WebView on it. Rejects unless called from the bundled app. */
  setServer(options: { url: string }): Promise<void>
  /** Forgets the server and restarts the WebView on the bundled app. Allowed from any origin. */
  clearServer(): Promise<void>
  /** Reloads the WebView on the stored start URL. */
  restart(): Promise<void>
  /** The device's push switch and the token last sent to the server. */
  pushState(): Promise<{ enabled: boolean; token: string | null }>
  /** Stores the token and turns the push switch on. */
  setPush(options: { token: string }): Promise<void>
  /** Removes the push switch and the token. */
  clearPush(): Promise<void>
  info(): Promise<{ debuggable?: boolean; domains?: unknown; unreachable?: unknown; host?: unknown }>
}

let holder: { shell: RumboShellPlugin } | undefined

/**
 * Returns a holder, never the plugin itself: a Capacitor plugin is a Proxy whose `then` is not implemented, so a
 * promise resolved with it never settles. Registers once (a second registerPlugin call warns).
 */
export async function rumboShell(): Promise<{ shell: RumboShellPlugin }> {
  if (!holder) {
    const { registerPlugin } = await import('@capacitor/core')
    holder = { shell: registerPlugin<RumboShellPlugin>('RumboShell') }
  }
  return holder
}
