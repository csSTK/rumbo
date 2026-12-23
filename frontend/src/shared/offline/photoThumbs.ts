/** Cache Storage name of the journal photo thumbnails (filled by the service worker, see sw.ts). */
export const PHOTO_THUMB_CACHE = 'rumbo-photo-thumbs'

/** Matches GET /api/trips/{trip}/photos/{photo}/thumb. Shared by the service worker and its tests. */
export const PHOTO_THUMB_PATH = /^\/api\/trips\/[^/]+\/photos\/[^/]+\/thumb$/

/** Message the page posts to the service worker: drop in-flight thumbnail fetches and delete cached thumbnails. */
export const PURGE_MESSAGE = 'PURGE_PHOTO_THUMBS'

const ACK_TIMEOUT_MS = 1000

/** Deletes the cached thumbnails of one trip (it left the device). */
export async function deleteTripPhotoThumbs(tripId: string): Promise<void> {
  if (typeof caches === 'undefined') return
  const cache = await caches.open(PHOTO_THUMB_CACHE)
  const prefix = `/api/trips/${encodeURIComponent(tripId)}/photos/`
  for (const req of await cache.keys()) {
    if (new URL(req.url).pathname.startsWith(prefix)) await cache.delete(req)
  }
}

/** Tells the service worker to purge (one trip or all) and waits for it, so no in-flight fetch refills the cache. */
async function askWorkerToPurge(tripId?: string): Promise<void> {
  const container = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
  // A hard-reloaded page has no controller, but the worker still caches for the other tabs.
  const worker = container?.controller ?? (await container?.getRegistration?.())?.active
  if (!worker) return
  await new Promise<void>((resolve) => {
    const channel = new MessageChannel()
    const timer = setTimeout(resolve, ACK_TIMEOUT_MS)
    channel.port1.onmessage = () => {
      clearTimeout(timer)
      resolve()
    }
    worker.postMessage(tripId ? { type: PURGE_MESSAGE, tripId } : { type: PURGE_MESSAGE }, [channel.port2])
  })
}

/** Purges one trip's cached thumbnails (membership lost). */
export async function purgeTripPhotoThumbs(tripId: string): Promise<void> {
  await askWorkerToPurge(tripId)
  await deleteTripPhotoThumbs(tripId)
}

/** Removes every cached thumbnail (sign-out: another user may sign in on this device). */
export async function clearPhotoThumbs(): Promise<void> {
  await askWorkerToPurge()
  if (typeof caches === 'undefined') return
  await caches.delete(PHOTO_THUMB_CACHE)
}

// --- service worker side ---

interface GuardState {
  generation?: number
}

export interface PhotoThumbGuard {
  plugin: {
    requestWillFetch(p: { request: Request; state?: GuardState }): Promise<Request>
    cacheWillUpdate(p: { request: Request; response: Response; state?: GuardState }): Promise<Response | null>
  }
  /** Marks every fetch started so far as stale: its response is no longer cached. */
  purged(): void
}

/** Workbox plugin that refuses to cache a thumbnail whose fetch began before a purge. */
export function createPhotoThumbGuard(): PhotoThumbGuard {
  let generation = 0
  return {
    plugin: {
      async requestWillFetch({ request, state }) {
        if (state) state.generation = generation
        return request
      },
      async cacheWillUpdate({ response, state }) {
        return state?.generation === undefined || state.generation === generation ? response : null
      },
    },
    purged() {
      generation += 1
    },
  }
}

interface PurgeEventLike {
  data: unknown
  ports: ReadonlyArray<{ postMessage(m: unknown): void }>
  waitUntil(p: Promise<unknown>): void
}

/** Handles the page's purge message inside the worker. Returns true when the message was one. */
export function handlePhotoThumbPurge(event: PurgeEventLike, guard: PhotoThumbGuard): boolean {
  const data = event.data as { type?: string; tripId?: string } | null
  if (data?.type !== PURGE_MESSAGE) return false
  guard.purged()
  const work = (async () => {
    if (typeof data.tripId === 'string') await deleteTripPhotoThumbs(data.tripId)
    else if (typeof caches !== 'undefined') await caches.delete(PHOTO_THUMB_CACHE)
    event.ports[0]?.postMessage('done')
  })().catch(() => event.ports[0]?.postMessage('failed'))
  event.waitUntil(work)
  return true
}
