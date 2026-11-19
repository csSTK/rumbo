import { renderHook, act } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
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
