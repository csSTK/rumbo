import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../shared/offline/db'
import { useFuelEstimate } from './hooks'

const T = 'trip-1'
const NOW = '2026-12-01T00:00:00Z'
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, version: 1, deleted_at: null, ...extra })

beforeEach(async () => {
  await db.setMeta('cursor', 'c')
  await db.memberships.put({ trip_id: T, role: 'owner' })
  await db.trips.put(
    row(T, {
      title: 'Coast', travel_style: 'road_trip', vehicle_profile: 'car', currency: 'EUR',
      fuel_consumption_per_100: '7.00', fuel_price: '1.7890', fuel_price_currency: 'EUR',
      fuel_price_trip: '1.7890', fuel_price_rate_date: '2026-12-01',
    }),
  )
  await db.days.bulkPut([row('d1', { trip_id: T, position: 0 })])
  await db.places.bulkPut([
    row('p1', { name: 'A', longitude: 0, latitude: 0, country_code: 'PT' }),
    row('p2', { name: 'B', longitude: 1, latitude: 1, country_code: 'PT' }),
  ])
  await db.stops.bulkPut([
    row('s1', { day_id: 'd1', place_id: 'p1', position: 0 }),
    row('s2', { day_id: 'd1', place_id: 'p2', position: 1 }),
  ])
  await db.route_legs.bulkPut([
    row('l1', { trip_id: T, from_stop_id: 's1', to_stop_id: 's2', distance_m: 100_000 }),
    row('l2', { trip_id: T, origin_end: 'start', from_stop_id: null, to_stop_id: 's1', distance_m: 50_000 }),
    row('l3', { trip_id: T, from_stop_id: 's1', to_stop_id: 's2', distance_m: 999_000, deleted_at: NOW }),
  ])
})

afterEach(async () => {
  await db.clearAll()
})

describe('useFuelEstimate', () => {
  it('estimates from the local store, origin legs included and deleted legs ignored', async () => {
    const { result } = renderHook(() => useFuelEstimate(T))
    await waitFor(() => expect(result.current).not.toBeUndefined())
    expect(result.current?.kind).toBe('estimate')
    const estimate = result.current?.kind === 'estimate' ? result.current.estimate : null
    expect(estimate?.perDay.get('d1')?.distanceM).toBe(150_000)
    expect(estimate?.totalMinor).toBe(1878)
  })

  it('reports a pending price while the converted price is missing', async () => {
    await db.trips.update(T, { fuel_price_trip: null })
    const { result } = renderHook(() => useFuelEstimate(T))
    await waitFor(() => expect(result.current).toEqual({ kind: 'pending_price' }))
  })
})
