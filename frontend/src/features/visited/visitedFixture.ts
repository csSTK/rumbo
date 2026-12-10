import type { VisitedPayload, VisitedStats } from './api'

const stats = (over: Partial<VisitedStats>): VisitedStats => ({
  countries: 0,
  places: 0,
  trips: 0,
  nights: 0,
  km_driven: 0,
  km_other: 0,
  first_trip: null,
  latest_trip: null,
  ...over,
})

/** Two trips: Portugal and Spain in 2025, Portugal again in 2026. */
export const PAYLOAD: VisitedPayload = {
  years: [2026, 2025],
  stats: stats({
    countries: 2,
    places: 3,
    trips: 2,
    nights: 12,
    km_driven: 1234.4,
    km_other: 560,
    first_trip: { trip_id: 't1', name: 'Iberia', date: '2025-05-01' },
    latest_trip: { trip_id: 't2', name: 'Algarve', date: '2026-06-03' },
  }),
  stats_by_year: {
    '2026': stats({ countries: 1, places: 1, trips: 1, nights: 3, km_driven: 80, latest_trip: { trip_id: 't2', name: 'Algarve', date: '2026-06-03' }, first_trip: { trip_id: 't2', name: 'Algarve', date: '2026-06-01' } }),
    '2025': stats({ countries: 2, places: 2, trips: 1, nights: 9, km_driven: 1154 }),
  },
  countries: [
    { code: 'PT', years: [2025, 2026], trip_ids: ['t1', 't2'] },
    { code: 'ES', years: [2025], trip_ids: ['t1'] },
  ],
  places: [
    { id: 'p1', name: 'Lisboa', lon: -9.1, lat: 38.7, country: 'PT', kind: 'stay', years: [2025], trip_ids: ['t1'], visits: [{ trip_id: 't1', day_id: 'd1', date: '2025-05-01' }] },
    { id: 'p2', name: 'Madrid', lon: -3.7, lat: 40.4, country: 'ES', kind: 'stay', years: [2025], trip_ids: ['t1'], visits: [{ trip_id: 't1', day_id: 'd2', date: '2025-05-05' }] },
    { id: 'p3', name: 'Faro', lon: -7.9, lat: 37, country: 'PT', kind: 'stay', years: [2025, 2026], trip_ids: ['t1', 't2'], visits: [{ trip_id: 't1', day_id: 'd3', date: '2025-05-08' }, { trip_id: 't2', day_id: 'd4', date: '2026-06-02' }] },
  ],
  trips: [
    { id: 't1', name: 'Iberia', travel_style: 'road_trip', first_date: '2025-05-01', last_date: '2025-05-09', countries: ['PT', 'ES'], years: [2025] },
    { id: 't2', name: 'Algarve', travel_style: 'city_trip', first_date: '2026-06-01', last_date: '2026-06-03', countries: ['PT'], years: [2026] },
  ],
}

export const EMPTY: VisitedPayload = {
  years: [],
  stats: stats({}),
  stats_by_year: {},
  countries: [],
  places: [],
  trips: [],
}
