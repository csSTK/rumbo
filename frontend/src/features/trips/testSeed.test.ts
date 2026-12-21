import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { seedItinerary } from './testSeed'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = { id: TRIP_ID, title: 'Portugal' }

afterEach(() => vi.unstubAllGlobals())

describe('seedItinerary', () => {
  it('settles a sync of the previous test, so its late pull cannot write into the new seed', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.startsWith('/api/sync')) return Response.json({ code: 'nf' }, { status: 404 })
        await held
        return Response.json({
          cursor: 'c1',
          memberships: [{ trip_id: TRIP_ID, role: 'owner' }],
          trips: [],
          days: [],
          stops: [],
          places: [],
          route_legs: [{ id: 'late-leg', version: 2, trip_id: TRIP_ID, deleted_at: null, duration_s: 2700 }],
        })
      }),
    )
    const previous = syncEngine.syncNow() // "the previous test" ends with this pull still in flight
    const seeding = seedItinerary(trip, 'viewer', [])
    await new Promise((r) => setTimeout(r, 50))
    release() // the late response arrives after the next test started seeding
    await seeding
    await previous
    expect(await db.route_legs.toArray()).toEqual([])
  })
})
