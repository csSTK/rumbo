import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PHOTO_THUMB_CACHE,
  PHOTO_THUMB_PATH,
  clearPhotoThumbs,
  createPhotoThumbGuard,
  deleteTripPhotoThumbs,
  handlePhotoThumbPurge,
} from './photoThumbs'

afterEach(() => vi.unstubAllGlobals())

function fakeCaches(urls: string[]) {
  const kept = new Set(urls)
  const cache = {
    keys: vi.fn(async () => [...kept].map((u) => ({ url: u }))),
    delete: vi.fn(async (req: { url: string }) => kept.delete(req.url)),
  }
  vi.stubGlobal('caches', { open: vi.fn(async () => cache), delete: vi.fn(async () => true) })
  return kept
}

describe('photo thumbnail route', () => {
  it('matches only thumbnail paths', () => {
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/photos/p1/thumb')).toBe(true)
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/photos/p1/file')).toBe(false)
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/days/d1/photos')).toBe(false)
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/photos/p1/thumb/x')).toBe(false)
  })
})

describe('deleteTripPhotoThumbs', () => {
  it('removes only the thumbnails of the given trip', async () => {
    const kept = fakeCaches([
      'https://x.test/api/trips/t1/photos/p1/thumb',
      'https://x.test/api/trips/t1/photos/p2/thumb',
      'https://x.test/api/trips/t2/photos/p3/thumb',
    ])
    await deleteTripPhotoThumbs('t1')
    expect([...kept]).toEqual(['https://x.test/api/trips/t2/photos/p3/thumb'])
  })
})

describe('thumbnail cache guard (service worker)', () => {
  const req = new Request('https://x.test/api/trips/t1/photos/p1/thumb')
  const res = new Response('img', { status: 200 })

  it('stores a response that was fetched without a purge in between', async () => {
    const guard = createPhotoThumbGuard()
    const state = {}
    await guard.plugin.requestWillFetch({ request: req, state })
    expect(await guard.plugin.cacheWillUpdate({ request: req, response: res, state })).toBe(res)
  })

  it('drops a response whose fetch started before a purge', async () => {
    const guard = createPhotoThumbGuard()
    const state = {}
    await guard.plugin.requestWillFetch({ request: req, state })
    guard.purged()
    expect(await guard.plugin.cacheWillUpdate({ request: req, response: res, state })).toBeNull()
  })

  it('stores fetches that start after a purge', async () => {
    const guard = createPhotoThumbGuard()
    guard.purged()
    const state = {}
    await guard.plugin.requestWillFetch({ request: req, state })
    expect(await guard.plugin.cacheWillUpdate({ request: req, response: res, state })).toBe(res)
  })

  it('purge message invalidates in-flight fetches, deletes the cache and acknowledges', async () => {
    const guard = createPhotoThumbGuard()
    const state = {}
    await guard.plugin.requestWillFetch({ request: req, state })
    fakeCaches([])
    const post = vi.fn()
    const waits: Promise<unknown>[] = []
    handlePhotoThumbPurge(
      { data: { type: 'PURGE_PHOTO_THUMBS' }, ports: [{ postMessage: post }], waitUntil: (p: Promise<unknown>) => waits.push(p) },
      guard,
    )
    await Promise.all(waits)
    expect(await guard.plugin.cacheWillUpdate({ request: req, response: res, state })).toBeNull()
    expect(post).toHaveBeenCalled()
    expect((globalThis.caches as unknown as { delete: ReturnType<typeof vi.fn> }).delete).toHaveBeenCalledWith(PHOTO_THUMB_CACHE)
  })

  it('trip purge message deletes only that trip and invalidates in-flight fetches', async () => {
    const guard = createPhotoThumbGuard()
    const state = {}
    await guard.plugin.requestWillFetch({ request: req, state })
    const kept = fakeCaches(['https://x.test/api/trips/t1/photos/p1/thumb', 'https://x.test/api/trips/t2/photos/p2/thumb'])
    const waits: Promise<unknown>[] = []
    handlePhotoThumbPurge(
      { data: { type: 'PURGE_PHOTO_THUMBS', tripId: 't1' }, ports: [], waitUntil: (p: Promise<unknown>) => waits.push(p) },
      guard,
    )
    await Promise.all(waits)
    expect([...kept]).toEqual(['https://x.test/api/trips/t2/photos/p2/thumb'])
    expect(await guard.plugin.cacheWillUpdate({ request: req, response: res, state })).toBeNull()
  })
})

describe('clearPhotoThumbs from a page the worker does not control (hard reload)', () => {
  it('still tells the active worker to purge, so fetches of other tabs are not cached', async () => {
    fakeCaches([])
    const postMessage = vi.fn((_message: unknown, ports: MessagePort[]) => ports[0].postMessage('done'))
    vi.stubGlobal('navigator', { serviceWorker: { controller: null, getRegistration: async () => ({ active: { postMessage } }) } })
    await clearPhotoThumbs()
    expect(postMessage).toHaveBeenCalledWith({ type: 'PURGE_PHOTO_THUMBS' }, expect.anything())
  })
})
