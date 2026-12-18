// What the native shell reports about itself (RumboShell.info): whether this is a debug build (cleartext http to the
// emulator host is allowed) and, on iOS, the build-time RUMBO_IOS_SERVER_DOMAINS list the app may connect to.
import { nativePlatform } from './platform'

export type ShellInfo = {
  platform: 'ios' | 'android' | null
  /** Debug build: http is accepted for localhost (and 10.0.2.2 on Android). */
  debuggable: boolean
  /** iOS only: hosts the build allows ("host" or "*.host"). Empty means the build allows no server at all. */
  allowedDomains: string[]
  /** The stored server failed to load at cold start and the shell fell back to the bundled origin (one launch only). */
  unreachable: boolean
  /** Host of the stored server when `unreachable`, else null. */
  host: string | null
}

/** Asks the shell. A shell that cannot answer (older build) gives the strict defaults: release rules, no list. */
export async function getShellInfo(): Promise<ShellInfo> {
  const platform = nativePlatform()
  try {
    const { registerPlugin } = await import('@capacitor/core')
    const info = await registerPlugin<{ info(): Promise<{ debuggable?: boolean; domains?: unknown; unreachable?: unknown; host?: unknown }> }>('RumboShell').info()
    const domains = Array.isArray(info.domains)
      ? info.domains.filter((d): d is string => typeof d === 'string').map((d) => d.trim().toLowerCase()).filter(Boolean)
      : []
    const unreachable = info.unreachable === true
    const host = typeof info.host === 'string' && info.host.trim() ? info.host.trim().toLowerCase() : null
    return {
      platform,
      debuggable: info.debuggable === true,
      allowedDomains: platform === 'ios' ? domains : [],
      unreachable,
      host: unreachable ? host : null,
    }
  } catch {
    return { platform, debuggable: false, allowedDomains: [], unreachable: false, host: null }
  }
}

/** The result of an HTTP GET made by the native layer (no CORS from the bundled origin). */
export type ProbeResponse = { status: number; data: unknown }

/** GETs `url` through the native HTTP layer; rejects on a network error or after `timeoutMs`. */
export async function nativeGet(url: string, timeoutMs: number): Promise<ProbeResponse> {
  const { CapacitorHttp } = await import('@capacitor/core')
  const request = CapacitorHttp.get({
    url,
    connectTimeout: timeoutMs,
    readTimeout: timeoutMs,
    headers: { Accept: 'application/json' },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
  })
  try {
    const response = await Promise.race([request, timeout])
    let data: unknown = response.data
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data)
      } catch {
        /* not JSON: stays a string */
      }
    }
    return { status: response.status, data }
  } finally {
    clearTimeout(timer)
  }
}
