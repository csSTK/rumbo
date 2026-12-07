import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { type StickerInfo, stickersQuery } from './api'

const STICKERS: StickerInfo[] = [
  { country_code: 'DE', sticker: 'Umweltplakette', requirement: 'sticker', info_url: 'https://example.test/de', as_of: '2026-01-01' },
  { country_code: 'ES', sticker: 'DGT-Distintivo', requirement: 'registration', info_url: null, as_of: '2026-01-01' },
]

describe('stickersQuery', () => {
  afterEach(async () => {
    vi.unstubAllGlobals()
    await db.clearAll()
  })
  const read = () => new QueryClient().fetchQuery({ ...stickersQuery, retry: false })

  it('stores the sticker table in Dexie meta', async () => {
    const fetchMock = vi.fn(async (..._args: unknown[]) => Response.json(STICKERS))
    vi.stubGlobal('fetch', fetchMock)
    expect(await read()).toEqual(STICKERS)
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/low-emission-zones/stickers')
    expect(await db.getMeta('emissionStickers')).toEqual(STICKERS)
  })

  it('returns the stored copy when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(STICKERS)))
    await read()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
    expect(await read()).toEqual(STICKERS)
  })

  it('rejects when the request fails and nothing is stored', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
    await expect(read()).rejects.toThrow()
  })
})
