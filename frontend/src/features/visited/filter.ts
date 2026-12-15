import type { VisitedCountry, VisitedPayload, VisitedPlace, VisitedStats, VisitedTrip } from './api'

export type YearFilter = number | 'all'

export interface FilteredVisited {
  stats: VisitedStats
  places: VisitedPlace[]
  countries: VisitedCountry[]
  trips: VisitedTrip[]
}

const EMPTY_STATS: VisitedStats = {
  countries: 0,
  places: 0,
  trips: 0,
  nights: 0,
  km_driven: 0,
  km_other: 0,
  first_trip: null,
  latest_trip: null,
}

/** One year's (or all years') view of the payload, client-side so every year works offline. */
export function filterByYear(payload: VisitedPayload, year: YearFilter): FilteredVisited {
  if (year === 'all') {
    return { stats: payload.stats, places: payload.places, countries: payload.countries, trips: payload.trips }
  }
  return {
    stats: payload.stats_by_year[String(year)] ?? EMPTY_STATS,
    places: payload.places.filter((p) => p.years.includes(year)),
    countries: payload.countries.filter((c) => c.years.includes(year)),
    trips: payload.trips.filter((t) => t.years.includes(year)),
  }
}
