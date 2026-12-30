import { renderHook, act } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { useDayEdits } from './useDayEdits'

const T = '11111111-1111-4111-8111-111111111111'
const place = { id: 'p-h', name: 'Hotel', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: 'hotel' }

beforeEach(async () => {
  await db.clearAll()
  await db.trips.put({ id: T, version: 1, title: 't', deleted_at: null })
  await db.memberships.put({ trip_id: T, role: 'editor' })
  await db.days.put({ id: 'd1', version: 1, trip_id: T, position: 0, lodging_id: null, deleted_at: null })
})

describe('useDayEdits lodgings', () => {
  it('adds, updates and removes a lodging through the local store', async () => {
    const { result } = renderHook(() => useDayEdits(T))
    let id: string | undefined
    await act(async () => {
      id = await result.current.addLodging(place, ['d1'], { notes: 'n' })
    })
    expect(id).toBeDefined()
    expect(await db.outbox.get(`lodgings:${id}`)).toBeDefined()
    await act(async () => {
      await result.current.updateLodging(id!, { notes: 'm' })
    })
    expect((await db.lodgings.get(id!))?.notes).toBe('m')
    await act(async () => {
      await result.current.removeLodging(id!)
    })
    expect((await db.days.get('d1'))?.lodging_id).toBeNull()
    expect(await db.lodgings.get(id!)).toBeUndefined() // never synced: forgotten
    expect(result.current.failed).toBe(false)
  })

  it('reports failed when the write is refused', async () => {
    const { result } = renderHook(() => useDayEdits(T))
    await act(async () => {
      expect(await result.current.addLodging(place, ['missing'])).toBeUndefined()
    })
    expect(result.current.failed).toBe(true)
  })
})

describe('useDayEdits nights', () => {
  it('keeps the removed day without a stay when asked to', async () => {
    await db.stays.put({ id: 'A', version: 1, trip_id: T, place_id: 'p-h', position: 0, nights: 2, notes: null, deleted_at: null })
    await db.days.update('d1', { stay_id: 'A' })
    await db.days.put({ id: 'd2', version: 1, trip_id: T, position: 1, stay_id: 'A', lodging_id: null, deleted_at: null })
    const { result } = renderHook(() => useDayEdits(T))
    await act(async () => {
      await result.current.setNights('A', 1, true)
    })
    expect((await db.days.get('d2'))?.stay_id).toBeNull()
    expect((await db.days.get('d2'))?.deleted_at).toBeNull()
  })
})

describe('useDayEdits reorder', () => {
  const stop = (id: string, position: number) => ({ id, version: 1, day_id: 'd1', position, place_id: 'p-h', kind: 'sight', planned_arrival: null, planned_departure: null, deleted_at: null })

  it('writes the new order through the outbox and skips stops already in place', async () => {
    await db.places.put({ id: 'p-h', version: 1, deleted_at: null, name: 'Hotel', longitude: 0, latitude: 0, country_code: 'PT' })
    for (const [i, id] of ['a', 'b', 'c', 'd'].entries()) await db.stops.put(stop(id, i))
    const { result } = renderHook(() => useDayEdits(T))
    await act(async () => {
      await result.current.reorder(['a', 'd', 'c', 'b'])
    })
    const order = (await db.stops.toArray()).sort((x, y) => (x.position as number) - (y.position as number)).map((s) => s.id)
    expect(order).toEqual(['a', 'd', 'c', 'b'])
    expect(await db.outbox.get('stops:d')).toBeDefined()
    expect(await db.outbox.get('stops:a')).toBeUndefined() // already in place: no write
    expect(result.current.failed).toBe(false)
  })

  it('reorders stops with non-contiguous positions and queues only the moved stop', async () => {
    await db.places.put({ id: 'p-h', version: 1, deleted_at: null, name: 'Hotel', longitude: 0, latitude: 0, country_code: 'PT' })
    await db.stops.put(stop('a', 0))
    await db.stops.put(stop('b', 5))
    await db.stops.put(stop('c', 9))
    const { result } = renderHook(() => useDayEdits(T))
    await act(async () => {
      await result.current.reorder(['a', 'c', 'b'])
    })
    const order = (await db.stops.toArray()).sort((x, y) => (x.position as number) - (y.position as number)).map((s) => s.id)
    expect(order).toEqual(['a', 'c', 'b'])
    expect(await db.outbox.get('stops:c')).toBeDefined() // the moved stop
    expect(await db.outbox.get('stops:a')).toBeUndefined() // already first: no write
    expect(await db.outbox.get('stops:b')).toBeUndefined() // the server renumbers the others itself
    expect(result.current.failed).toBe(false)
  })
})

describe('useDayEdits failures', () => {
  it('logs a failed write with context instead of swallowing it', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result } = renderHook(() => useDayEdits(T))
    await act(async () => {
      expect(await result.current.addLodging(place, ['missing'])).toBeUndefined()
    })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('Day edit'), { tripId: T }, expect.anything())
    spy.mockRestore()
  })
})

describe('useDayEdits search adds', () => {
  const stopPlace = { id: 'p-s', name: 'Museum', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: null }

  it('reports a refused search add without setting failed', async () => {
    await db.memberships.put({ trip_id: T, role: 'viewer' })
    const { result } = renderHook(() => useDayEdits(T))
    await act(async () => {
      expect(await result.current.addFromSearch('d1', stopPlace)).toBeUndefined()
    })
    expect(result.current.failed).toBe(false)
  })

  it('still reports a refused add from another source as failed', async () => {
    await db.memberships.put({ trip_id: T, role: 'viewer' })
    const { result } = renderHook(() => useDayEdits(T))
    await act(async () => {
      expect(await result.current.add('d1', stopPlace)).toBeUndefined()
    })
    expect(result.current.failed).toBe(true)
  })
})
