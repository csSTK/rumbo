import Dexie, { type EntityTable } from 'dexie'
import { TILEJSON_URL } from './mapStyle'
import { SOURCE_MAX_ZOOM, tileUrl, type CorridorPlan } from './tiles'

export { TILEJSON_URL }

/**
 * Cache Storage cache for offline map tiles. The service worker answers requests for the tile
 * host from this cache first (see vite.config.ts); it never writes to it, only this module does.
 */
export const TILE_CACHE = 'rumbo-tiles'

/** Which tiles a trip needs, so deleting one trip keeps tiles another trip still uses. */
export interface TripTiles {
  tripId: string
  /** Every tile URL of the trip's corridor. */
  urls: string[]
  /** Bytes of the tiles stored so far, by URL. */
  sizes: Record<string, number>
  bytes: number
  complete: boolean
  updatedAt: number
}

class TileIndexDb extends Dexie {
  trips!: EntityTable<TripTiles, 'tripId'>
  constructor() {
    super('rumbo-tile-index')
    this.version(1).stores({ trips: 'tripId' })
  }
}

const index = new TileIndexDb()

export function tileCacheSupported(): boolean {
  return typeof caches !== 'undefined'
}

export function readTripTiles(tripId: string): Promise<TripTiles | undefined> {
  return index.trips.get(tripId)
}

/** Bytes of all stored tiles, each shared tile counted once. */
export async function totalTileBytes(): Promise<number> {
  const unique = new Map<string, number>()
  for (const trip of await index.trips.toArray()) {
    for (const [url, size] of Object.entries(trip.sizes)) unique.set(url, size)
  }
  let total = 0
  for (const size of unique.values()) total += size
  return total
}

/** Drops all tile bookkeeping (the cached responses stay until trips are deleted). */
export async function clearTileIndex(): Promise<void> {
  await index.trips.clear()
}

export interface DownloadOptions {
  fetchFn?: typeof fetch
  concurrency?: number
  signal?: AbortSignal
  /** Tiles done so far (including ones already stored) and the total. */
  onProgress?: (done: number, total: number) => void
}

const DEFAULT_CONCURRENCY = 6
const SAVE_EVERY = 50

async function storeResponse(cache: Cache, url: string, res: Response): Promise<number> {
  const copy = res.clone()
  await cache.put(url, res)
  return (await copy.arrayBuffer()).byteLength
}

async function tileTemplate(cache: Cache, fetchFn: typeof fetch, signal?: AbortSignal): Promise<string> {
  let res = await cache.match(TILEJSON_URL)
  if (!res) {
    const fresh = await fetchFn(TILEJSON_URL, { signal })
    if (!fresh.ok) throw new Error(`Map style unavailable (${fresh.status})`)
    await storeResponse(cache, TILEJSON_URL, fresh.clone())
    res = fresh
  }
  const json = (await res.json()) as { tiles?: string[] }
  const template = json.tiles?.[0]
  if (!template) throw new Error('Map style has no tile URL')
  return template
}

/**
 * Downloads the corridor's tiles into the tile cache with limited concurrency. Idempotent and
 * resumable: tiles already stored are skipped, progress is saved as it goes, and a failure or
 * abort leaves the trip marked incomplete so the next run continues.
 */
export async function downloadTripTiles(
  tripId: string,
  plan: CorridorPlan,
  { fetchFn = fetch, concurrency = DEFAULT_CONCURRENCY, signal, onProgress }: DownloadOptions = {},
): Promise<void> {
  const cache = await caches.open(TILE_CACHE)
  const template = await tileTemplate(cache, fetchFn, signal)
  const urls = plan.tiles
    .filter((t) => t.z <= SOURCE_MAX_ZOOM)
    .map((t) => tileUrl(template, t))
  const previous = await index.trips.get(tripId)
  const sizes: Record<string, number> = previous?.sizes ?? {}
  // A resume with a different plan: drop what the trip no longer needs, unless another trip does.
  const wanted = new Set(urls)
  const stale = [...new Set([...(previous?.urls ?? []), ...Object.keys(sizes)])].filter((u) => !wanted.has(u))
  if (stale.length > 0) {
    for (const url of stale) delete sizes[url]
    const kept = await urlsOfOtherTrips(tripId)
    await Promise.all(stale.filter((u) => !kept.has(u)).map((u) => cache.delete(u)))
  }
  let done = 0
  const total = urls.length
  const save = (complete: boolean) =>
    index.trips.put({
      tripId,
      urls,
      sizes: { ...sizes },
      bytes: Object.values(sizes).reduce((a, b) => a + b, 0),
      complete,
      updatedAt: Date.now(),
    })
  await save(false)

  let next = 0
  let failure: unknown = null
  const worker = async () => {
    while (failure === null) {
      if (signal?.aborted) throw new DOMException('The download was aborted', 'AbortError')
      const i = next++
      if (i >= urls.length) return
      const url = urls[i]
      try {
        if (!(url in sizes)) {
          const hit = await cache.match(url)
          if (hit) {
            sizes[url] = (await hit.arrayBuffer()).byteLength // stored earlier or by another trip
          } else {
            const res = await fetchFn(url, { signal })
            if (!res.ok) throw new Error(`Tile download failed (${res.status})`)
            sizes[url] = await storeResponse(cache, url, res)
          }
        }
      } catch (error) {
        failure ??= error
        return
      }
      onProgress?.(++done, total)
      if (done % SAVE_EVERY === 0) await save(false)
    }
  }
  const workers = Array.from({ length: Math.max(1, concurrency) }, () =>
    worker().catch((error) => {
      failure ??= error
    }),
  )
  await Promise.all(workers)
  if (failure !== null) {
    await save(false)
    throw failure
  }
  await save(true)
}

async function urlsOfOtherTrips(tripId: string): Promise<Set<string>> {
  const kept = new Set<string>()
  for (const other of await index.trips.toArray()) {
    if (other.tripId !== tripId) for (const url of other.urls) kept.add(url)
  }
  return kept
}

/** Removes every stored tile and all bookkeeping (sign-out, or another user signing in). */
export async function clearOfflineTiles(): Promise<void> {
  await index.trips.clear()
  if (tileCacheSupported()) await caches.delete(TILE_CACHE)
}

/** Removes a trip's tiles from the cache, except tiles another trip still uses. */
export async function deleteTripTiles(tripId: string): Promise<void> {
  const trip = await index.trips.get(tripId)
  await index.trips.delete(tripId)
  const cache = await caches.open(TILE_CACHE)
  if (trip) {
    const kept = new Set<string>()
    for (const other of await index.trips.toArray()) for (const url of other.urls) kept.add(url)
    await Promise.all(trip.urls.filter((url) => !kept.has(url)).map((url) => cache.delete(url)))
  }
  if ((await index.trips.count()) === 0) await cache.delete(TILEJSON_URL)
}
