import Dexie, { type EntityTable } from 'dexie'
import { db } from '../../shared/offline/db'
import { StaleStoreError, storeGuard, watchStore } from '../../shared/offline/userKey'
import { glyphUrls, isGlyphUrl, TILE_CACHE_NAME, TILEJSON_URL } from './tileConstants'
import { SOURCE_MAX_ZOOM, tileUrl, type CorridorPlan } from './tiles'

export { TILEJSON_URL }

/**
 * Cache Storage cache for offline map tiles. The service worker answers requests for the tile
 * host from this cache first (see vite.config.ts); it never writes to it, only this module does.
 */
export const TILE_CACHE = TILE_CACHE_NAME

/** Which tiles a trip needs, so deleting one trip keeps tiles another trip still uses. */
export interface TripTiles {
  tripId: string
  /** Every tile URL of the trip's corridor. */
  urls: string[]
  /** Bytes of the tiles stored so far, by URL. */
  sizes: Record<string, number>
  bytes: number
  complete: boolean
  /** Fingerprint of the corridor this record was downloaded for; absent on older records. */
  fingerprint?: string
  /** Tile URL template the URLs were built from; absent on older records (unknown). */
  template?: string
  /**
   * Set when a complete map became incomplete only because the tile template changed (nothing was
   * interrupted): the UI says "outdated" and offers an update instead of a resume. A new download
   * rewrites the record and clears it.
   */
  templateChanged?: true
  /** Tiles are stored but the record predates label glyphs: place names are missing offline until the map is downloaded again. */
  labelsMissing?: true
  updatedAt: number
}

/**
 * Short fingerprint of the corridor's tile set (FNV-1a over the sorted tile keys). The corridor
 * is derived from stop coordinates and route geometries, so it changes exactly when a stop or
 * route change moves the tiles the trip needs. Compared with the stored one it detects an
 * outdated offline map from local data alone.
 */
export function corridorFingerprint(plan: CorridorPlan): string {
  let h = 0x811c9dc5
  const keys = plan.tiles.map((t) => `${t.z}/${t.x}/${t.y}`).sort()
  for (const ch of keys.join(';')) {
    h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0
  }
  return `${keys.length}:${h.toString(16)}`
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
  failedTrips.clear()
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

/** Throws once the download must not write any more (a wipe or user switch in any tab). */
type AssertFresh = () => Promise<void>

/** A cache write no wipe can slip past: checked right before, and taken back when one happened during it. */
async function putIfFresh(cache: Cache, url: string, res: Response, assertFresh: AssertFresh): Promise<void> {
  await assertFresh()
  await cache.put(url, res)
  await assertFresh().catch(async (error: unknown) => {
    await cache.delete(url)
    throw error
  })
}

async function storeResponse(cache: Cache, url: string, res: Response, assertFresh: AssertFresh): Promise<number> {
  const copy = res.clone()
  await putIfFresh(cache, url, res, assertFresh)
  return (await copy.arrayBuffer()).byteLength
}

function templateOf(json: { tiles?: string[] }): string {
  const template = json.tiles?.[0]
  if (!template) throw new Error('Map style has no tile URL')
  return template
}

/**
 * The current tile URL template, network first: a fresh TileJSON (bypassing the HTTP cache)
 * overwrites the cached copy. The cached copy is used only when the fetch fails (offline) or
 * answers non-OK; with neither it throws. Without `assertFresh` it only reads (verify must not
 * recreate the entry after a removal or wipe). `fresh` tells whether the network answered.
 */
async function currentTemplate(
  cache: Cache,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
  assertFresh?: AssertFresh,
): Promise<{ template: string; fresh: boolean }> {
  let status = 0
  let answer: { res: Response; template: string } | undefined
  try {
    const res = await fetchFn(TILEJSON_URL, { signal, cache: 'no-store' })
    if (res.ok) answer = { res, template: templateOf((await res.clone().json()) as { tiles?: string[] }) }
    else status = res.status
  } catch (error) {
    if (signal?.aborted) throw error
  }
  if (answer) {
    // Outside the try: a refused or failed write is an error, not a reason to use the cached copy.
    if (assertFresh) await putIfFresh(cache, TILEJSON_URL, answer.res, assertFresh)
    return { template: answer.template, fresh: true }
  }
  const cached = await cache.match(TILEJSON_URL)
  if (!cached) throw new Error(`Map style unavailable (${status || 'offline'})`)
  return { template: templateOf((await cached.json()) as { tiles?: string[] }), fresh: false }
}

/** True when every URL was built from the template (for records that do not store it). */
function urlsMatchTemplate(urls: string[], template: string): boolean {
  const pattern = template
    .split(/(\{[zxy]\})/)
    .map((part) => (/^\{[zxy]\}$/.test(part) ? '\\d+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  const re = new RegExp(`^${pattern}$`)
  return urls.filter((u) => !isGlyphUrl(u)).every((u) => re.test(u))
}

interface ActiveDownload {
  tripId: string
  controller: AbortController
  settled: Promise<unknown>
  progress: TileDownloadProgress
}
const active = new Set<ActiveDownload>()

/** Tiles done so far and the total of a running download. */
export interface TileDownloadProgress {
  done: number
  total: number
}
const listeners = new Set<() => void>()
/** Trips whose last download failed (not aborted); cleared by the next download, a remove or a wipe. */
const failedTrips = new Set<string>()
function notify(): void {
  for (const l of listeners) l()
}

/** Subscribes to start, progress and end of downloads (the registry outlives any component). */
export function subscribeTileDownloads(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The running download of a trip, a stable object until its next progress step. */
export function getTileDownload(tripId: string): TileDownloadProgress | undefined {
  for (const d of active) if (d.tripId === tripId) return d.progress
  return undefined
}

/** True when the trip's last download failed and nothing has started or removed it since. */
export function tileDownloadFailed(tripId: string): boolean {
  return failedTrips.has(tripId)
}

/** Cancels the trip's running download (the record stays incomplete, so it can be resumed). */
export function cancelTripDownload(tripId: string): void {
  for (const d of active) if (d.tripId === tripId) d.controller.abort()
}

/**
 * Aborts every running download and resolves once they have all stopped, so a wipe that follows
 * cannot be undone by a download re-creating cache or index entries.
 */
export async function abortTileDownloads(): Promise<void> {
  const running = [...active]
  for (const d of running) d.controller.abort()
  await Promise.all(running.map((d) => d.settled))
}

/**
 * Downloads the corridor's tiles into the tile cache with limited concurrency. Idempotent and
 * resumable: tiles already stored are skipped, progress is saved as it goes, and a failure or
 * abort leaves the trip marked incomplete so the next run continues.
 */
export function downloadTripTiles(tripId: string, plan: CorridorPlan, options: DownloadOptions = {}): Promise<void> {
  const controller = new AbortController()
  const outer = options.signal
  if (outer?.aborted) controller.abort()
  else outer?.addEventListener('abort', () => controller.abort(), { once: true })
  failedTrips.delete(tripId)
  const entry: ActiveDownload = { tripId, controller, settled: Promise.resolve(), progress: { done: 0, total: plan.count + glyphUrls().length } }
  const run = runGuarded(tripId, plan, controller, {
    ...options,
    onProgress: (done, total) => {
      entry.progress = { done, total }
      notify()
      options.onProgress?.(done, total)
    },
  })
  entry.settled = run.then(
    () => undefined,
    (error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'AbortError')) failedTrips.add(tripId)
    },
  )
  active.add(entry)
  void entry.settled.then(() => {
    active.delete(entry)
    notify()
  })
  notify()
  return run
}

/**
 * Runs the download for the store as it is now: a wipe or user switch, also in another tab (which
 * cannot call `abortTileDownloads` here), aborts it and nothing more is written.
 */
async function runGuarded(tripId: string, plan: CorridorPlan, controller: AbortController, options: DownloadOptions): Promise<void> {
  // A wipe (clearOfflineTiles) during the download: its index rows must not be written back.
  const generation = wipeGeneration
  // Only a stale store reads as an abort; a failed read is passed on, the map control shows it.
  const refused = (error: unknown): never => {
    if (!(error instanceof StaleStoreError)) throw error
    controller.abort()
    throw new DOMException('The download was aborted', 'AbortError')
  }
  const check = await storeGuard(db).catch(refused)
  const unwatch = watchStore(check, () => {
    // Another user now: this user's failure must not show for them.
    failedTrips.clear()
    notify()
    controller.abort()
  })
  const assertFresh = () => check().catch(refused)
  try {
    await runDownload(tripId, plan, { ...options, signal: controller.signal }, generation, assertFresh)
  } finally {
    unwatch()
  }
}

async function runDownload(
  tripId: string,
  plan: CorridorPlan,
  { fetchFn = fetch, concurrency = DEFAULT_CONCURRENCY, signal, onProgress }: DownloadOptions,
  generation: number,
  assertFresh: AssertFresh,
): Promise<void> {
  const cache = await caches.open(TILE_CACHE)
  const { template } = await currentTemplate(cache, fetchFn, signal, assertFresh)
  // Label glyphs first: without them a stored map has no place or road names offline. They are
  // part of the trip's urls, so deleting one trip keeps the glyphs another trip still lists.
  const urls = [
    ...glyphUrls(),
    ...plan.tiles.filter((t) => t.z <= SOURCE_MAX_ZOOM).map((t) => tileUrl(template, t)),
  ]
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
  const fingerprint = corridorFingerprint(plan)
  let done = 0
  const total = urls.length
  const save = async (complete: boolean) => {
    if (generation !== wipeGeneration) return
    await assertFresh()
    await index.trips.put({
      tripId,
      urls,
      sizes: { ...sizes },
      bytes: Object.values(sizes).reduce((a, b) => a + b, 0),
      complete,
      fingerprint,
      template,
      updatedAt: Date.now(),
    })
    // The index is its own database: take the row back when a wipe happened during the write.
    await assertFresh().catch(async (error: unknown) => {
      await index.trips.delete(tripId)
      throw error
    })
  }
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
        // Always look in the cache: the index can be stale when the browser evicted tiles.
        const hit = await cache.match(url)
        if (hit) {
          if (!(url in sizes)) sizes[url] = (await hit.arrayBuffer()).byteLength // stored earlier or by another trip
        } else {
          delete sizes[url]
          const res = await fetchFn(url, { signal })
          // A glyph range the host does not have must not fail the whole map: labels in that range are skipped.
          if (!res.ok && isGlyphUrl(url)) {
            onProgress?.(++done, total)
            continue
          }
          if (!res.ok) throw new Error(`Tile download failed (${res.status})`)
          sizes[url] = await storeResponse(cache, url, res, assertFresh)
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
    await save(false).catch(() => undefined) // the first error is the one to report
    throw failure
  }
  await save(true)
}

/** Bumped by every wipe, so a verifyTripTiles that started before it never writes after it. */
let wipeGeneration = 0

const TILEJSON_TIMEOUT_MS = 5000

/** Read-only template refresh that gives up after a few seconds (hanging connection): null then. */
async function refreshTemplateWithTimeout(
  cache: Cache,
  fetchFn: typeof fetch,
): Promise<{ template: string; fresh: boolean } | null> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, TILEJSON_TIMEOUT_MS)
  })
  try {
    return await Promise.race([
      currentTemplate(cache, fetchFn, controller.signal).catch(() => null),
      timedOut,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Checks the index against the cache and, online, the tile template (the browser may have evicted tiles, e.g. iOS under storage
 * pressure). Missing tiles are dropped from the sizes and a complete trip becomes incomplete, so
 * the UI offers a resume. Returns the up-to-date record; skips trips that are downloading now.
 */
export async function verifyTripTiles(
  tripId: string,
  { fetchFn = fetch }: { fetchFn?: typeof fetch } = {},
): Promise<TripTiles | undefined> {
  const trip = await index.trips.get(tripId)
  if (!trip || [...active].some((d) => d.tripId === tripId)) return trip
  const generation = wipeGeneration
  const cache = tileCacheSupported() ? await caches.open(TILE_CACHE) : null
  // Read-only refresh: a late write could recreate the TileJSON after a removal or wipe.
  // Online only: a changed tile template (the map host moved its tiles) makes the stored URLs
  // useless, so the trip needs a resume. Offline, or when the network gave no answer, skip it.
  let templateChanged = false
  if (cache) {
    const current = await refreshTemplateWithTimeout(cache, fetchFn)
    if (current?.fresh) {
      templateChanged = trip.template
        ? trip.template !== current.template
        : !urlsMatchTemplate(trip.urls, current.template)
    }
  }
  const sizes: Record<string, number> = {}
  let missing = false
  for (const url of trip.urls) {
    if (cache && (await cache.match(url))) {
      if (url in trip.sizes) sizes[url] = trip.sizes[url]
    } else if (!isGlyphUrl(url)) missing = true // a glyph range the host lacks is skipped, not missing
  }
  // A record from before glyphs were stored lists none: still usable (tiles are there), flagged so the UI asks for a new download.
  const labelsMissing = glyphUrls().some((u) => !trip.urls.includes(u))
  // A wipe during the scan: the record it checked is gone, so report what the store holds now.
  if (generation !== wipeGeneration) return index.trips.get(tripId)
  if (!missing && !templateChanged && !!trip.labelsMissing === labelsMissing && Object.keys(sizes).length === Object.keys(trip.sizes).length) return trip
  const next: TripTiles = {
    ...trip,
    sizes,
    bytes: Object.values(sizes).reduce((a, b) => a + b, 0),
    complete: trip.complete && !missing && !templateChanged,
    ...(templateChanged && trip.complete ? { templateChanged: true as const } : {}),
    ...(labelsMissing ? { labelsMissing: true as const } : {}),
    updatedAt: Date.now(),
  }
  // Write only if the entry is still the one we checked and no wipe happened since: a concurrent
  // delete (Remove offline map), a wipe (clearOfflineTiles) or a fresh download must not be undone
  // by this late write.
  return index.transaction('rw', index.trips, async () => {
    const current = await index.trips.get(tripId)
    if (generation !== wipeGeneration || !current || current.updatedAt !== trip.updatedAt) return current
    await index.trips.put(next)
    return next
  })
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
  wipeGeneration++
  failedTrips.clear()
  notify()
  await index.trips.clear()
  if (tileCacheSupported()) await caches.delete(TILE_CACHE)
}

/**
 * Removes a trip's tiles from the cache, except tiles another trip still uses. A download of the
 * trip that is still running is aborted and awaited first, so it cannot write the trip back. The
 * index row goes first (a concurrent verifyTripTiles then finds nothing to resurrect); if
 * deleting tiles fails, the trip is recorded again as incomplete so a retry can finish, and the
 * error is rethrown.
 */
export async function deleteTripTiles(tripId: string): Promise<void> {
  const running = [...active].filter((d) => d.tripId === tripId)
  for (const d of running) d.controller.abort()
  await Promise.all(running.map((d) => d.settled))
  failedTrips.delete(tripId)
  notify()
  const trip = await index.trips.get(tripId)
  await index.trips.delete(tripId)
  const cache = await caches.open(TILE_CACHE)
  if (trip) {
    const kept = new Set<string>()
    for (const other of await index.trips.toArray()) for (const url of other.urls) kept.add(url)
    const results = await Promise.allSettled(trip.urls.filter((url) => !kept.has(url)).map((url) => cache.delete(url)))
    const failed = results.find((r) => r.status === 'rejected')
    if (failed) {
      await index.trips.put({ ...trip, sizes: {}, bytes: 0, complete: false, updatedAt: Date.now() })
      throw failed.reason
    }
  }
  if ((await index.trips.count()) === 0) await cache.delete(TILEJSON_URL)
}
