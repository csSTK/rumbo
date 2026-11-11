import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { stubApi } from '../assistant/testUtil'
import { pollsQuery } from './api'
import { poll, TRIP } from './testUtil'

beforeEach(async () => {
  await db.meta.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('pollsQuery offline copy', () => {
  it('serves the last stored polls of the trip after a reload when the request fails', async () => {
    stubApi({ [`GET /api/trips/${TRIP}/polls`]: () => Response.json([poll()]) })
    await client().fetchQuery(pollsQuery(TRIP))

    vi.unstubAllGlobals()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    const fresh = await client().fetchQuery(pollsQuery(TRIP))
    expect(fresh).toEqual([poll()])
  })

  it('keeps copies per trip: a network failure on another trip does not get this trip\'s polls', async () => {
    stubApi({ [`GET /api/trips/${TRIP}/polls`]: () => Response.json([poll()]) })
    await client().fetchQuery(pollsQuery(TRIP))
    vi.unstubAllGlobals()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    await expect(client().fetchQuery(pollsQuery('other'))).rejects.toBeTruthy()
  })

  it.each([401, 403])('rethrows a %i instead of serving the stored copy', async (status) => {
    stubApi({ [`GET /api/trips/${TRIP}/polls`]: () => Response.json([poll()]) })
    await client().fetchQuery(pollsQuery(TRIP))
    vi.unstubAllGlobals()
    stubApi({
      [`GET /api/trips/${TRIP}/polls`]: () => Response.json({ code: 'x', message: 'no' }, { status }),
    })
    await expect(client().fetchQuery(pollsQuery(TRIP))).rejects.toMatchObject({ status })
    if (status === 403) expect(await db.getMeta(`polls:${TRIP}`)).toBeUndefined()
  })

  it('still returns the fresh answer when storing it fails', async () => {
    stubApi({ [`GET /api/trips/${TRIP}/polls`]: () => Response.json([poll()]) })
    vi.spyOn(db, 'setMeta').mockRejectedValue(new Error('quota'))
    expect(await client().fetchQuery(pollsQuery(TRIP))).toEqual([poll()])
  })
})
