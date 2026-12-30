import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TILE_CACHE_NAME, glyphUrls, isGlyphUrl } from './tileConstants'
import {
  TILEJSON_URL,
  abortTileDownloads,
  clearOfflineTiles,
  corridorFingerprint,
  deleteTripTiles,
  downloadTripTiles,
  getTileDownload,
  subscribeTileDownloads,
  tileDownloadFailed,
  readTripTiles,
  totalTileBytes,
  verifyTripTiles,
} from './offlineTiles'
import { RumboDb } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { FakeCache } from '../../test/fakeCaches'
import { planCorridor } from './tiles'

let cache: FakeCache
const TEMPLATE = 'https://tiles.example/planet/v1/{z}/{x}/{y}.pbf'

function fakeFetch(failFor: (url: string) => boolean = () => false) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (failFor(url)) return new Response('x', { status: 500 })
    if (url === TILEJSON_URL) {
      return new Response(JSON.stringify({ tiles: [TEMPLATE], minzoom: 0, maxzoom: 14 }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(new Uint8Array(100)) // every tile is 100 bytes
  })
}

beforeEach(() => {
  cache = new FakeCache()
  vi.stubGlobal('caches', { open: async () => cache, delete: async () => true })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  const { clearTileIndex } = await import('./offlineTiles')
  await clearTileIndex()
})

const tilesOnly = (urls: string[]) => urls.filter((u) => !isGlyphUrl(u))

const line: [number, number][] = [
  [-9.14, 38.72],
  [-9.0, 38.8],
]

describe('downloadTripTiles', () => {
  it('stores the TileJSON and the corridor tiles, reports progress and size', async () => {
    const plan = planCorridor([line], [])
    const fetchFn = fakeFetch()
    const progress: number[] = []
    await downloadTripTiles('t1', plan, { fetchFn, onProgress: (d) => progress.push(d) })
    expect(cache.store.has(TILEJSON_URL)).toBe(true)
    expect(cache.store.has('https://tiles.example/planet/v1/10/486/392.pbf')).toBe(true)
    expect(progress.at(-1)).toBe(plan.count + glyphUrls().length)
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    const info = await readTripTiles('t1')
    expect(info?.complete).toBe(true)
    expect(info?.bytes).toBe((await totalTileBytes()))
    expect(info?.bytes).toBeGreaterThan(0)
  })

  it('limits concurrency', async () => {
    const plan = planCorridor([line], [])
    let active = 0
    let peak = 0
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === TILEJSON_URL) {
        return new Response(JSON.stringify({ tiles: [TEMPLATE], maxzoom: 14 }))
      }
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 1))
      active--
      return new Response(new Uint8Array(10))
    })
    await downloadTripTiles('t1', plan, { fetchFn, concurrency: 3 })
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThan(1)
  })

  it('is resumable: a second run fetches only what is missing', async () => {
    const plan = planCorridor([line], [])
    let n = 0
    const first = fakeFetch((url) => url !== TILEJSON_URL && ++n === 30)
    await expect(downloadTripTiles('t1', plan, { fetchFn: first })).rejects.toThrow()
    expect((await readTripTiles('t1'))?.complete).toBe(false)
    const second = fakeFetch()
    await downloadTripTiles('t1', plan, { fetchFn: second })
    const tileCalls = second.mock.calls.filter(([u]) => String(u) !== TILEJSON_URL).length
    expect(tileCalls).toBeLessThan(plan.count + glyphUrls().length - 20) // the tiles stored before the failure are skipped
    expect((await readTripTiles('t1'))?.complete).toBe(true)
    // all tiles of the plan now cached exactly once
    expect(cache.store.size).toBe(1 + (await readTripTiles('t1'))!.urls.length)
  })

  it('stops when aborted and keeps what it has', async () => {
    const plan = planCorridor([line], [])
    const ctl = new AbortController()
    const fetchFn = fakeFetch()
    await expect(
      downloadTripTiles('t1', plan, {
        fetchFn,
        signal: ctl.signal,
        onProgress: (d) => d >= 5 && ctl.abort(),
      }),
    ).rejects.toThrow(/abort/i)
    expect((await readTripTiles('t1'))?.complete).toBe(false)
  })
})

describe('label glyphs', () => {
  it('flags a record from before glyphs as missing labels, still complete, and a new download fetches only the glyphs', async () => {
    const plan = planCorridor([line], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    const info = (await readTripTiles('t1'))!
    for (const url of glyphUrls()) cache.store.delete(url)
    const { default: Dexie } = await import('dexie')
    const raw = new Dexie('rumbo-tile-index')
    raw.version(1).stores({ trips: 'tripId' })
    const old = tilesOnly(info.urls)
    await raw.table('trips').put({
      ...info,
      urls: old,
      sizes: Object.fromEntries(Object.entries(info.sizes).filter(([u]) => !isGlyphUrl(u))),
    })
    raw.close()
    const verified = await verifyTripTiles('t1', { fetchFn: fakeFetch() })
    expect(verified?.complete).toBe(true)
    expect(verified?.labelsMissing).toBe(true)
    const fetchFn = fakeFetch()
    await downloadTripTiles('t1', plan, { fetchFn })
    const fetched = fetchFn.mock.calls.map((c) => String(c[0])).filter((u) => u !== TILEJSON_URL)
    expect(fetched.sort()).toEqual(glyphUrls().sort())
    expect((await readTripTiles('t1'))?.complete).toBe(true)
  })

  it('skips a glyph file the host answers non-OK for and still completes the download', async () => {
    const missing = glyphUrls()[3]
    const fetchFn = fakeFetch((url) => url === missing)
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn })
    const info = (await readTripTiles('t1'))!
    expect(info.complete).toBe(true)
    expect(cache.store.has(missing)).toBe(false)
    expect(info.urls).toContain(missing)
    expect((await verifyTripTiles('t1', { fetchFn: fakeFetch() }))?.complete).toBe(true)
  })

  it('still fails the download when a tile answers non-OK', async () => {
    const fetchFn = fakeFetch((url) => url.startsWith('https://tiles.example/planet/v1/10/'))
    await expect(downloadTripTiles('t1', planCorridor([line], []), { fetchFn })).rejects.toThrow()
  })

  it('stores the glyph PBFs of every font stack and range the style needs', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const urls = glyphUrls()
    expect(urls).toContain('https://tiles.openfreemap.org/fonts/Noto%20Sans%20Regular/0-255.pbf')
    expect(urls).toContain('https://tiles.openfreemap.org/fonts/Noto%20Sans%20Bold/256-511.pbf')
    for (const url of urls) expect(cache.store.has(url)).toBe(true)
    expect((await readTripTiles('t1'))!.urls).toEqual(expect.arrayContaining(urls))
  })

  it('keeps shared glyphs while another trip needs them and removes them with the last trip', async () => {
    const plan = planCorridor([line], [])
    const other = planCorridor([[[2.3, 48.8], [2.4, 48.9]]], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    await downloadTripTiles('t2', other, { fetchFn: fakeFetch() })
    await deleteTripTiles('t1')
    for (const url of glyphUrls()) expect(cache.store.has(url)).toBe(true)
    await deleteTripTiles('t2')
    for (const url of glyphUrls()) expect(cache.store.has(url)).toBe(false)
  })

  it('does not read glyphs as an outdated tile template for records without a template', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const info = (await readTripTiles('t1'))!
    expect(tilesOnly(info.urls).length).toBeLessThan(info.urls.length)
    expect((await verifyTripTiles('t1', { fetchFn: fakeFetch() }))?.complete).toBe(true)
  })
})

describe('deleteTripTiles', () => {
  it('removes a trip tiles but keeps tiles another trip still uses', async () => {
    const plan = planCorridor([line], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    await downloadTripTiles('t2', plan, { fetchFn: fakeFetch() })
    const before = cache.store.size
    await deleteTripTiles('t1')
    expect(cache.store.size).toBe(before) // t2 still references all of them
    expect(await readTripTiles('t1')).toBeUndefined()

    const other = planCorridor(
      [
        [
          [2.3, 48.8],
          [2.4, 48.9],
        ],
      ],
      [],
    )
    await downloadTripTiles('t3', other, { fetchFn: fakeFetch() })
    await deleteTripTiles('t3')
    expect(cache.store.size).toBe(before)
    await deleteTripTiles('t2')
    expect(cache.store.size).toBe(0) // TileJSON goes with the last trip
    expect(await totalTileBytes()).toBe(0)
  })
})

describe('deleteTripTiles robustness', () => {
  it('aborts a running download of the trip first, so it cannot write the trip back', async () => {
    const plan = planCorridor([line], [])
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE], maxzoom: 14 }))
      await gate
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      return new Response(new Uint8Array(10))
    })
    const running = downloadTripTiles('t1', plan, { fetchFn })
    const settled = running.then(() => 'ok', (e: Error) => e.name)
    await vi.waitFor(() => expect(fetchFn.mock.calls.length).toBeGreaterThan(1))
    const removing = deleteTripTiles('t1')
    release()
    await removing
    expect(await settled).toBe('AbortError')
    expect(await readTripTiles('t1')).toBeUndefined()
    expect(cache.store.size).toBe(0)
  })

  it('keeps the trip recorded as incomplete when deleting a tile fails, so a retry can finish', async () => {
    const plan = planCorridor([line], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    const real = cache.delete.bind(cache)
    let failing = true
    cache.delete = async (req: string | Request) => {
      if (failing) throw new Error('storage busy')
      return real(req)
    }
    await expect(deleteTripTiles('t1')).rejects.toThrow('storage busy')
    const left = await readTripTiles('t1')
    expect(left?.complete).toBe(false)
    failing = false
    await deleteTripTiles('t1')
    expect(await readTripTiles('t1')).toBeUndefined()
    expect(cache.store.size).toBe(0)
  })
})

describe('resume with a changed plan', () => {
  it('drops tiles that are no longer planned, so deleting leaves an empty cache', async () => {
    const planA = planCorridor([line], [])
    const planB = planCorridor([[[2.3, 48.8], [2.4, 48.9]]], [])
    let n = 0
    const failing = fakeFetch((url) => url !== TILEJSON_URL && ++n === 30)
    await expect(downloadTripTiles('t1', planA, { fetchFn: failing })).rejects.toThrow()
    await downloadTripTiles('t1', planB, { fetchFn: fakeFetch() })
    const info = await readTripTiles('t1')
    expect(Object.keys(info!.sizes).sort()).toEqual([...info!.urls].sort())
    expect(cache.store.size).toBe(1 + info!.urls.length)
    await deleteTripTiles('t1')
    expect(cache.store.size).toBe(0)
  })
})

describe('clearOfflineTiles', () => {
  it('empties the index and deletes the cache', async () => {
    const del = vi.fn(async () => true)
    vi.stubGlobal('caches', { open: async () => cache, delete: del })
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    await clearOfflineTiles()
    expect(await readTripTiles('t1')).toBeUndefined()
    expect(await totalTileBytes()).toBe(0)
    expect(del).toHaveBeenCalledWith(TILE_CACHE_NAME)
  })
})

describe('verifyTripTiles', () => {
  it('keeps a complete trip complete while every tile is cached', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const info = await verifyTripTiles('t1', { fetchFn: fakeFetch() })
    expect(info?.complete).toBe(true)
  })

  it('marks the trip incomplete when tiles were evicted, and drops them from the sizes', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const before = (await readTripTiles('t1'))!
    cache.store.delete(tilesOnly(before.urls)[0])
    cache.store.delete(tilesOnly(before.urls)[1])
    const info = await verifyTripTiles('t1', { fetchFn: fakeFetch() })
    expect(info?.complete).toBe(false)
    expect(Object.keys(info!.sizes)).toHaveLength(before.urls.length - 2)
    expect(info!.bytes).toBe(before.bytes - 200)
    expect((await readTripTiles('t1'))?.complete).toBe(false)
  })

  it('resolves when the TileJSON fetch never answers, skipping the template check', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const hanging = vi.fn(() => new Promise<Response>(() => {}))
      const pending = verifyTripTiles('t1', { fetchFn: hanging as unknown as typeof fetch })
      await vi.advanceTimersByTimeAsync(10_000)
      const info = await pending
      expect(hanging).toHaveBeenCalled()
      expect(info?.complete).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the trip incomplete when the whole cache is gone', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    cache.store.clear()
    const verified = await verifyTripTiles('t1', { fetchFn: fakeFetch() })
    expect(verified?.complete).toBe(false)
  })

  it('does not resurrect a trip removed while it was being verified', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const urls = tilesOnly((await readTripTiles('t1'))!.urls)
    cache.store.delete(urls[0]) // forces a write at the end of verify
    const realMatch = cache.match.bind(cache)
    let removed: Promise<void> | undefined
    cache.match = async (req: string | Request) => {
      removed ??= deleteTripTiles('t1')
      await removed
      return realMatch(req)
    }
    expect(await verifyTripTiles('t1', { fetchFn: fakeFetch() })).toBeUndefined()
    expect(await readTripTiles('t1')).toBeUndefined()
  })

  it('returns undefined when the tiles were wiped during the cache scan, even without evictions', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const realMatch = cache.match.bind(cache)
    let wiped: Promise<void> | undefined
    cache.match = async (req: string | Request) => {
      wiped ??= clearOfflineTiles()
      await wiped
      return realMatch(req)
    }
    expect(await verifyTripTiles('t1', { fetchFn: fakeFetch() })).toBeUndefined()
    expect(await readTripTiles('t1')).toBeUndefined()
  })

  it('does not write the evicted-tile update after a wipe during the scan', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const urls = tilesOnly((await readTripTiles('t1'))!.urls)
    cache.store.delete(urls[0])
    const realMatch = cache.match.bind(cache)
    let wiped: Promise<void> | undefined
    cache.match = async (req: string | Request) => {
      wiped ??= clearOfflineTiles()
      await wiped
      return realMatch(req)
    }
    expect(await verifyTripTiles('t1', { fetchFn: fakeFetch() })).toBeUndefined()
    expect(await readTripTiles('t1')).toBeUndefined()
  })

  it('returns undefined for an unknown trip', async () => {
    expect(await verifyTripTiles('nope', { fetchFn: fakeFetch() })).toBeUndefined()
  })

  it('a resume refetches only the evicted tiles', async () => {
    const plan = planCorridor([line], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    const urls = tilesOnly((await readTripTiles('t1'))!.urls)
    cache.store.delete(urls[0])
    const second = fakeFetch()
    await downloadTripTiles('t1', plan, { fetchFn: second })
    const tileCalls = second.mock.calls.filter(([u]) => String(u) !== TILEJSON_URL).map(([u]) => String(u))
    expect(tileCalls).toEqual([urls[0]])
    expect(cache.store.has(urls[0])).toBe(true)
    expect((await readTripTiles('t1'))?.complete).toBe(true)
  })
})

describe('abortTileDownloads', () => {
  it('aborts running downloads and resolves once they settled, so a wipe afterwards stays empty', async () => {
    const plan = planCorridor([line], [])
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === TILEJSON_URL) {
        return new Response(JSON.stringify({ tiles: [TEMPLATE], maxzoom: 14 }))
      }
      await gate
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      return new Response(new Uint8Array(10))
    })
    const running = downloadTripTiles('t1', plan, { fetchFn })
    const settled = running.then(
      () => 'ok',
      (e: Error) => e.name,
    )
    await vi.waitFor(() => expect(fetchFn.mock.calls.length).toBeGreaterThan(1))
    const aborting = abortTileDownloads()
    release()
    await aborting
    expect(await settled).toBe('AbortError')
    await clearOfflineTiles()
    expect(await readTripTiles('t1')).toBeUndefined()
  })

  it('resolves when nothing is downloading', async () => {
    await expect(abortTileDownloads()).resolves.toBeUndefined()
  })
})

describe('wipe during a download', () => {
  it('does not write an index row when a wipe happens while the download runs', async () => {
    const plan = planCorridor([line], [])
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE], maxzoom: 14 }))
      await gate
      return new Response(new Uint8Array(10))
    })
    const running = downloadTripTiles('t1', plan, { fetchFn })
    await vi.waitFor(() => expect(fetchFn.mock.calls.length).toBeGreaterThan(1))
    await clearOfflineTiles()
    release()
    await running
    expect(await readTripTiles('t1')).toBeUndefined()
  })
})

describe('corridorFingerprint', () => {
  it('is stable for the same corridor and differs when the corridor changes', () => {
    const a = corridorFingerprint(planCorridor([line], []))
    expect(corridorFingerprint(planCorridor([line], []))).toBe(a)
    expect(corridorFingerprint(planCorridor([line], [[2.35, 48.85]]))).not.toBe(a)
  })

  it('is stored with the trip when a download finishes', async () => {
    const plan = planCorridor([line], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    expect((await readTripTiles('t1'))?.fingerprint).toBe(corridorFingerprint(plan))
  })

  it('an update to a new corridor reuses cached tiles, fetches only new ones and drops unused ones', async () => {
    const oldPlan = planCorridor([line], [])
    await downloadTripTiles('t1', oldPlan, { fetchFn: fakeFetch() })
    const oldUrls = (await readTripTiles('t1'))!.urls
    const newPlan = planCorridor([line], [[-8.6, 41.15]])
    const fetchFn = fakeFetch()
    await downloadTripTiles('t1', newPlan, { fetchFn })
    const info = (await readTripTiles('t1'))!
    expect(info.complete).toBe(true)
    expect(info.fingerprint).toBe(corridorFingerprint(newPlan))
    const fetched = fetchFn.mock.calls.map((c) => String(c[0])).filter((u) => u !== TILEJSON_URL)
    expect(fetched.length).toBe(info.urls.filter((u) => !oldUrls.includes(u) && !isGlyphUrl(u)).length)
    expect(fetched.length).toBeGreaterThan(0)
  })
})

const NEW_TEMPLATE = 'https://tiles.example/planet/v2/{z}/{x}/{y}.pbf'

function tileJsonFetch(template: string) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [template], maxzoom: 14 }))
    return new Response(new Uint8Array(100))
  })
}

function seedTileJson(template: string) {
  cache.store.set(TILEJSON_URL, new Response(JSON.stringify({ tiles: [template], maxzoom: 14 })))
}

describe('tile template refresh', () => {
  it('replaces a stale cached TileJSON with the network answer and uses the new template', async () => {
    seedTileJson('https://tiles.example/planet/v0/{z}/{x}/{y}.pbf')
    const fetchFn = fakeFetch()
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn })
    const info = (await readTripTiles('t1'))!
    expect(tilesOnly(info.urls).every((u) => u.startsWith('https://tiles.example/planet/v1/'))).toBe(true)
    expect(info.template).toBe(TEMPLATE)
    const cached = await (await cache.match(TILEJSON_URL))!.json()
    expect(cached.tiles[0]).toBe(TEMPLATE)
    expect((fetchFn.mock.calls as unknown[][]).find(([u]) => String(u) === TILEJSON_URL)?.[1]).toMatchObject({ cache: 'no-store' })
  })

  it('falls back to the cached TileJSON when the fetch rejects', async () => {
    seedTileJson(TEMPLATE)
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === TILEJSON_URL) throw new TypeError('offline')
      return new Response(new Uint8Array(100))
    })
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn })
    expect((await readTripTiles('t1'))?.complete).toBe(true)
    expect((await verifyTripTiles('t1', { fetchFn }))?.complete).toBe(true)
  })

  it('falls back to the cached TileJSON when the network answer is not ok', async () => {
    seedTileJson(TEMPLATE)
    const fetchFn = fakeFetch((url) => url === TILEJSON_URL)
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn })
    expect(tilesOnly((await readTripTiles('t1'))!.urls)[0].startsWith('https://tiles.example/planet/v1/')).toBe(true)
  })

  it('throws when the fetch fails and nothing is cached', async () => {
    const fetchFn = fakeFetch((url) => url === TILEJSON_URL)
    await expect(downloadTripTiles('t1', planCorridor([line], []), { fetchFn })).rejects.toThrow(/unavailable/)
  })
})

describe('template change detection', () => {
  it('marks a complete trip incomplete when the current template differs from the stored one', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const info = await verifyTripTiles('t1', { fetchFn: tileJsonFetch(NEW_TEMPLATE) })
    expect(info?.complete).toBe(false)
    expect((await readTripTiles('t1'))?.complete).toBe(false)
  })

  it('flags a complete trip as outdated by the template, an interrupted one is not flagged', async () => {
    const plan = planCorridor([line], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    const info = await verifyTripTiles('t1', { fetchFn: tileJsonFetch(NEW_TEMPLATE) })
    expect(info?.templateChanged).toBe(true)
    expect((await readTripTiles('t1'))?.templateChanged).toBe(true)
    // An interrupted download whose template also changed stays a plain resume.
    let n = 0
    const interrupted = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE], maxzoom: 14 }))
      if (++n >= 3) return new Response('x', { status: 500 })
      return new Response(new Uint8Array(100))
    })
    await downloadTripTiles('t2', planCorridor([[[10, 50], [10.3, 50.2]]], []), { fetchFn: interrupted }).catch(() => undefined)
    expect((await readTripTiles('t2'))?.complete).toBe(false)
    const after = await verifyTripTiles('t2', { fetchFn: tileJsonFetch(NEW_TEMPLATE) })
    expect(after?.complete).toBe(false)
    expect(after?.templateChanged).toBeUndefined()
  })

  it('does not flag a complete trip whose tiles were only evicted', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    cache.store.delete([...cache.store.keys()].find((k) => k !== TILEJSON_URL && !isGlyphUrl(k))!)
    const info = await verifyTripTiles('t1', { fetchFn: fakeFetch() })
    expect(info?.complete).toBe(false)
    expect(info?.templateChanged).toBeUndefined()
  })

  it('flags an older record without a stored template by its URLs', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    const rec = (await readTripTiles('t1'))!
    const { template: _drop, ...old } = rec
    void _drop
    const { clearTileIndex } = await import('./offlineTiles')
    await clearTileIndex()
    const idb = await import('dexie')
    await new idb.default('rumbo-tile-index').open().then(async (db) => {
      await db.table('trips').put(old)
      db.close()
    })
    expect((await verifyTripTiles('t1', { fetchFn: fakeFetch() }))?.complete).toBe(true)
    expect((await verifyTripTiles('t1', { fetchFn: tileJsonFetch(NEW_TEMPLATE) }))?.complete).toBe(false)
  })

  it('leaves a complete trip complete when the template is unchanged', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    expect((await verifyTripTiles('t1', { fetchFn: fakeFetch() }))?.complete).toBe(true)
  })

  it('leaves a complete trip complete when offline, even if the cached template changed', async () => {
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    seedTileJson(NEW_TEMPLATE)
    const offline = vi.fn(async () => {
      throw new TypeError('offline')
    })
    expect((await verifyTripTiles('t1', { fetchFn: offline }))?.complete).toBe(true)
  })

  it('a resume after a template change stores the new URLs and removes old ones no other trip needs', async () => {
    const plan = planCorridor([line], [])
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    const oldUrls = tilesOnly((await readTripTiles('t1'))!.urls)
    await verifyTripTiles('t1', { fetchFn: tileJsonFetch(NEW_TEMPLATE) })
    await downloadTripTiles('t1', plan, { fetchFn: tileJsonFetch(NEW_TEMPLATE) })
    const info = (await readTripTiles('t1'))!
    expect(info.complete).toBe(true)
    expect(info.template).toBe(NEW_TEMPLATE)
    expect(tilesOnly(info.urls).every((u) => u.includes('/v2/'))).toBe(true)
    expect(oldUrls.some((u) => cache.store.has(u))).toBe(false)
    expect(cache.store.size).toBe(1 + info.urls.length)
  })
})

describe('verifyTripTiles in flight during a removal', () => {
  it.each([
    ['the last trip is removed', () => deleteTripTiles('t1')],
    ['the tiles are wiped', () => clearOfflineTiles()],
  ])('does not recreate the TileJSON entry when %s while the template fetch is pending', async (_name, remove) => {
    vi.stubGlobal('caches', {
      open: async () => cache,
      delete: async () => {
        cache.store.clear()
        return true
      },
    })
    await downloadTripTiles('t1', planCorridor([line], []), { fetchFn: fakeFetch() })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const slow = vi.fn(async () => {
      await gate
      return new Response(JSON.stringify({ tiles: [NEW_TEMPLATE], maxzoom: 14 }))
    })
    const verifying = verifyTripTiles('t1', { fetchFn: slow })
    await vi.waitFor(() => expect(slow).toHaveBeenCalled())
    await remove()
    release()
    await verifying
    expect(cache.store.has(TILEJSON_URL)).toBe(false)
  })
})

describe('a wipe in another tab', () => {
  const plan = planCorridor([line], [])
  let other: RumboDb

  beforeEach(async () => {
    other = new RumboDb()
    await other.setMeta(USER_KEY, 'u1')
  })
  afterEach(async () => {
    await other.delete()
    const { db } = await import('../../shared/offline/db')
    await db.open()
  })

  const tiles = () => [...cache.store.keys()].filter((u) => u.endsWith('.pbf'))

  /** What the other tab's wipe does: new wipe id first, then index and cache. */
  async function wipeElsewhere() {
    await other.clearAll()
    const { clearTileIndex } = await import('./offlineTiles')
    await clearTileIndex()
    cache.store.clear()
  }

  /** The TileJSON answers at once, tiles wait for `release` (and ignore or honour the abort signal). */
  function gatedFetch(honourAbort: boolean) {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const base = fakeFetch()
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== TILEJSON_URL) {
        await new Promise<void>((resolve, reject) => {
          void gate.then(resolve)
          if (honourAbort) init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
      }
      return base(input)
    })
    return { fetchFn, release }
  }

  it('stops the running download', async () => {
    const { fetchFn } = gatedFetch(true)
    const run = downloadTripTiles('t1', plan, { fetchFn })
    const aborted = expect(run).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(fetchFn.mock.calls.length).toBeGreaterThan(1))
    await wipeElsewhere()
    await aborted
    expect(await readTripTiles('t1')).toBeUndefined()
  })

  it('does not cache a tile answered after the wipe', async () => {
    const { fetchFn, release } = gatedFetch(false)
    const run = downloadTripTiles('t1', plan, { fetchFn })
    const aborted = expect(run).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(fetchFn.mock.calls.length).toBeGreaterThan(1))
    await wipeElsewhere()
    release()
    await aborted
    expect(tiles()).toEqual([])
    expect(await readTripTiles('t1')).toBeUndefined()
  })

  it('takes back a tile whose cache write overlapped the wipe', async () => {
    let wiped = false
    const put = cache.put.bind(cache)
    vi.spyOn(cache, 'put').mockImplementation(async (key, res) => {
      if (!wiped && String(key).endsWith('.pbf')) {
        wiped = true
        await wipeElsewhere()
      }
      await put(key, res)
    })
    await expect(downloadTripTiles('t1', plan, { fetchFn: fakeFetch(), concurrency: 1 })).rejects.toMatchObject({ name: 'AbortError' })
    expect(tiles()).toEqual([])
    expect(await readTripTiles('t1')).toBeUndefined()
  })
})

describe('a failing read of the store', () => {
  const plan = planCorridor([line], [])

  beforeEach(async () => {
    // The tests above leave a user this tab has seen behind.
    const { db } = await import('../../shared/offline/db')
    await db.clearAll()
  })
  afterEach(() => vi.restoreAllMocks())

  async function failReads(times: number) {
    const { db } = await import('../../shared/offline/db')
    const real = db.getMeta.bind(db)
    let left = times
    vi.spyOn(db, 'getMeta').mockImplementation(((key: string) =>
      left-- > 0 ? Promise.reject(new Error('Connection lost')) : real(key)) as typeof db.getMeta)
  }

  /** Reads start to fail when `url` is asked for. */
  function failingFrom(matches: (url: string) => boolean, times: number) {
    const base = fakeFetch()
    let armed = true
    return vi.fn(async (input: RequestInfo | URL) => {
      if (armed && matches(String(input))) {
        armed = false
        await failReads(times)
      }
      return base(input)
    })
  }

  const moments: [string, (url: string) => boolean][] = [
    ['while the TileJSON is stored', (url) => url === TILEJSON_URL],
    ['while a tile is stored', (url) => url !== TILEJSON_URL],
  ]

  for (const times of [1, Infinity]) {
    const how = times === 1 ? 'once' : 'for good'

    it(`before the download starts (${how}) is passed on as it is`, async () => {
      await failReads(times)
      await expect(downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })).rejects.toThrow('Connection lost')
    })

    for (const [moment, matches] of moments) {
      it(`${moment} (${how}) is passed on as it is`, async () => {
        const run = downloadTripTiles('t1', plan, { fetchFn: failingFrom(matches, times), concurrency: 1 })
        await expect(run).rejects.toMatchObject({ name: 'Error', message: 'Connection lost' })
      })
    }
  }

  it('leaves a later download able to finish', async () => {
    const run = downloadTripTiles('t1', plan, { fetchFn: failingFrom((url) => url !== TILEJSON_URL, 1) })
    await expect(run).rejects.toThrow('Connection lost')
    await downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    expect((await readTripTiles('t1'))?.complete).toBe(true)
  })
})

describe('download registry', () => {
  it('reports progress to subscribers and forgets the download when it ends', async () => {
    const plan = planCorridor([line], [])
    const seen: (number | undefined)[] = []
    const off = subscribeTileDownloads(() => seen.push(getTileDownload('t1')?.done))
    const run = downloadTripTiles('t1', plan, { fetchFn: fakeFetch() })
    expect(getTileDownload('t1')).toEqual({ done: 0, total: plan.count + glyphUrls().length })
    await run
    off()
    expect(seen).toContain(plan.count + glyphUrls().length)
    await vi.waitFor(() => expect(getTileDownload('t1')).toBeUndefined())
    expect(tileDownloadFailed('t1')).toBe(false)
  })

  it('remembers a failed download until the next one starts, but not a cancelled one', async () => {
    const plan = planCorridor([line], [])
    await expect(downloadTripTiles('t1', plan, { fetchFn: fakeFetch((u) => u.endsWith('.pbf')) })).rejects.toThrow()
    await Promise.resolve()
    expect(tileDownloadFailed('t1')).toBe(true)
    const controller = new AbortController()
    controller.abort()
    await expect(downloadTripTiles('t1', plan, { fetchFn: fakeFetch(), signal: controller.signal })).rejects.toThrow()
    await Promise.resolve()
    expect(tileDownloadFailed('t1')).toBe(false)
  })
})
