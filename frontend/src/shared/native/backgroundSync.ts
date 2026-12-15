import type { SyncEngine } from '../offline/sync'
import { isNative, isShellOrigin } from './platform'

/** The OS wakes the app at most this often (minutes); a wake sooner after a completed run is skipped. */
export const MIN_INTERVAL_MINUTES = 30
/** Our own budget per wake (ms): iOS gives a background refresh about 30 s, so finish before the OS timeout. */
export const WAKE_BUDGET_MS = 25_000

export interface BackgroundSyncDeps {
  engine: Pick<SyncEngine, 'syncNow' | 'lastCompletedAt'>
  /** True while a user session is known. Signed out, a wake does nothing. */
  isSignedIn: () => boolean
}

/**
 * Runs one sync of the existing engine (outbox push, then delta pull) when the OS wakes the app in the background
 * (BGTaskScheduler on iOS, JobScheduler on Android through the background-fetch plugin). Native app only, never on
 * the bundled shell origin (no server, no session there). Returns a function that stops the wakes.
 *
 * The engine's single flight makes a wake during a foreground run join it, so nothing is pushed twice. Entries leave
 * the outbox only when the server answered, so finishing early (budget or OS timeout) loses nothing.
 */
export async function startBackgroundSync({ engine, isSignedIn }: BackgroundSyncDeps): Promise<() => Promise<void>> {
  if (!isNative() || isShellOrigin()) return async () => undefined
  const { BackgroundFetch } = await import('@transistorsoft/capacitor-background-fetch')
  // The plugin reuses one taskId for every wake, so exactly-once finish is tracked per event: each wake closes over its own
  // flag, and `open` maps the taskId to the wake in flight for the OS timeout callback.
  const open = new Map<string, () => void>()

  const due = () => {
    if (!isSignedIn() || !navigator.onLine) return false
    const last = engine.lastCompletedAt()
    return last === null || Date.now() - last >= MIN_INTERVAL_MINUTES * 60_000
  }

  const onEvent = async (taskId: string) => {
    let done = false
    // Only the newest wake of a task id may call the native finish: the OS knows the task by id alone, so a stale
    // wake finishing would end the new one early.
    const finish = () => {
      if (done) return
      done = true
      if (open.get(taskId) !== finish) return // superseded by a newer wake: never touches the plugin
      open.delete(taskId)
      BackgroundFetch.finish(taskId)
    }
    open.set(taskId, finish) // a previous open wake with this id is now stale: its finish() is a no-op
    let budget: ReturnType<typeof setTimeout> | undefined
    try {
      if (!due()) return
      await Promise.race([
        engine.syncNow(),
        new Promise<void>((resolve) => {
          budget = setTimeout(resolve, WAKE_BUDGET_MS)
        }),
      ])
    } catch {
      // The engine reports its own failures and keeps the outbox; a wake only has to end.
    } finally {
      clearTimeout(budget)
      finish()
    }
  }

  await BackgroundFetch.configure(
    {
      minimumFetchInterval: MIN_INTERVAL_MINUTES,
      requiredNetworkType: BackgroundFetch.NETWORK_TYPE_ANY,
      stopOnTerminate: true,
      startOnBoot: false,
      enableHeadless: false,
    },
    // The plugin ignores the return value; returning the promise lets a test await the wake.
    (taskId) => onEvent(taskId),
    (taskId) => open.get(taskId)?.(),
  )
  return async () => {
    await BackgroundFetch.stop()
  }
}
