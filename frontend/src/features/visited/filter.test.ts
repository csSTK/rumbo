import { describe, expect, it } from 'vitest'
import type { VisitedPayload, VisitedStats } from './api'
import { filterByYear } from './filter'

const stats = (over: Partial<VisitedStats>): VisitedStats => ({
  countries: 0, places: 0, trips: 0, nights: 0, km_driven: 0, km_other: 0, first_trip: null, latest_trip: null, ...over,
})

const place = (id: string, years: number[]) => ({
  id, name: id, lon: 1, lat: 2, country: 'PT', kind: 'stop' as const, years, trip_ids: [], visits: [],
})

const PAYLOAD: VisitedPayload = {
  years: [2025, 2026],
  stats: stats({ countries: 2, places: 3, trips: 2, nights: 9 }),
  stats_by_year: { '2025': stats({ countries: 1, places: 1, trips: 1, nights: 4 }), '2026': stats({ countries: 2, places: 2, trips: 1, nights: 5 }) },
  countries: [
    { code: 'PT', years: [2025, 2026], trip_ids: ['a', 'b'] },
    { code: 'ES', years: [2026], trip_ids: ['b'] },
  ],
  places: [place('p1', [2025]), place('p2', [2025, 2026]), place('p3', [2026])],
  trips: [
    { id: 'a', name: 'A', travel_style: 'road_trip', first_date: '2025-05-01', last_date: '2025-05-05', countries: ['PT'], years: [2025] },
    { id: 'b', name: 'B', travel_style: 'city_trip', first_date: '2026-05-01', last_date: '2026-05-05', countries: ['PT', 'ES'], years: [2026] },
  ],
}

describe('filterByYear', () => {
  it("returns the server stats and everything for 'all'", () => {
    const out = filterByYear(PAYLOAD, 'all')
    expect(out.stats).toBe(PAYLOAD.stats)
    expect(out.places).toHaveLength(3)
    expect(out.countries).toHaveLength(2)
    expect(out.trips).toHaveLength(2)
  })

  it('returns stats_by_year and only the entries of that year', () => {
    const out = filterByYear(PAYLOAD, 2025)
    expect(out.stats).toBe(PAYLOAD.stats_by_year['2025'])
    expect(out.places.map((p) => p.id)).toEqual(['p1', 'p2'])
    expect(out.countries.map((c) => c.code)).toEqual(['PT'])
    expect(out.trips.map((t) => t.id)).toEqual(['a'])
  })

  it('gives empty stats and lists for a year without data', () => {
    const out = filterByYear(PAYLOAD, 2020)
    expect(out.stats.trips).toBe(0)
    expect(out.places).toEqual([])
    expect(out.countries).toEqual([])
    expect(out.trips).toEqual([])
  })
})
