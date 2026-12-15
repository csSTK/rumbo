import { isNative, isShellOrigin } from './platform'

/** localStorage key set after the first request, so the question is asked once per install (not on every start). */
export const PERSIST_ASKED_KEY = 'rumbo.storagePersistAsked'

export type PersistOutcome = 'granted' | 'denied' | 'skipped'

/**
 * Native app on the Rumbo server origin only: asks the WebView to keep IndexedDB and the Cache Storage (offline trips,
 * attachments, service worker) from being evicted. Asked once per install; the result is logged to the local console
 * only (no telemetry). Never throws. The web build is unchanged.
 */
export async function requestPersistentStorage(): Promise<PersistOutcome> {
  if (!isNative() || isShellOrigin()) return 'skipped'
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage
  if (!storage?.persist) return 'skipped'
  try {
    if (localStorage.getItem(PERSIST_ASKED_KEY)) return 'skipped'
    const already = (await storage.persisted?.()) === true
    const granted = already || (await storage.persist())
    localStorage.setItem(PERSIST_ASKED_KEY, new Date().toISOString())
    console.info(`[rumbo] persistent storage ${granted ? 'granted' : 'denied'}`)
    return granted ? 'granted' : 'denied'
  } catch {
    return 'skipped'
  }
}
