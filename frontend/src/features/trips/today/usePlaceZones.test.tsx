import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Day, Stop } from '../api'
import { usePlaceZones } from './usePlaceZones'

function stop(placeId: string, timezone: string | null): Stop {
  return {
    id: `s-${placeId}`, day_id: 'd1', position: 0, place_id: placeId, kind: 'sight', planned_arrival: null,
    planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
    place: { id: placeId, name: placeId, longitude: 0, latitude: 0, country_code: 'PT', timezone },
  }
}

function day(stops: Stop[]): Day {
  return { id: 'd1', trip_id: 't', position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops }
}

describe('usePlaceZones', () => {
  it('maps each place of the days to its time zone, null when it has none', () => {
    const { result } = renderHook(() =>
      usePlaceZones([day([stop('p1', 'Europe/Lisbon'), stop('p2', null)])]),
    )
    expect(result.current).toEqual(new Map([['p1', 'Europe/Lisbon'], ['p2', null]]))
  })

  it('is undefined until the days are loaded', () => {
    const { result } = renderHook(() => usePlaceZones(undefined))
    expect(result.current).toBeUndefined()
  })
})
