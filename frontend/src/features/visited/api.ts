import { queryOptions } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'

/** Mirrors backend `visited/schemas.py` (`VisitedOut`). Dates are ISO `YYYY-MM-DD`. */
export interface VisitOut {
  trip_id: string
  day_id: string
  date: string
}

export interface VisitedPlace {
  id: string
  name: string
  lon: number
  lat: number
  country: string | null
  kind: 'stay' | 'lodging' | 'stop'
  years: number[]
  trip_ids: string[]
  visits: VisitOut[]
}

export interface VisitedCountry {
  code: string
  years: number[]
  trip_ids: string[]
}

export interface VisitedTrip {
  id: string
  name: string
  travel_style: string
  first_date: string
  last_date: string
  countries: string[]
  years: number[]
}

export interface TripRef {
  trip_id: string
  name: string
  date: string
}

export interface VisitedStats {
  countries: number
  places: number
  trips: number
  nights: number
  km_driven: number
  km_other: number
  first_trip: TripRef | null
  latest_trip: TripRef | null
}

export interface VisitedPayload {
  years: number[]
  stats: VisitedStats
  /** JSON object keys: the year as a string. */
  stats_by_year: Record<string, VisitedStats>
  countries: VisitedCountry[]
  places: VisitedPlace[]
  trips: VisitedTrip[]
}

export interface VisitedResult {
  /** Null only when the device is offline and no copy is stored. */
  payload: VisitedPayload | null
  /** ISO time of the successful fetch the payload comes from. */
  fetchedAt: string | null
  /** True when the payload is the device copy because the request failed. */
  stale: boolean
  /** True when there is neither a server answer nor a device copy. */
  offline: boolean
}

interface StoredVisited {
  payload: VisitedPayload
  fetchedAt: string
}

/** Dexie `meta` key of the device copy; `db.clearAll()` (sign-out, 401 wipe) removes it with the rest. */
export const visitedMetaKey = 'visited'

const isStored = (value: unknown): value is StoredVisited =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as StoredVisited).fetchedAt === 'string' &&
  typeof (value as StoredVisited).payload === 'object' &&
  (value as StoredVisited).payload !== null &&
  Array.isArray((value as StoredVisited).payload.places)

/**
 * My Where I've been payload. Every successful fetch is kept with its fetch time in the Dexie `meta`
 * table; when the request fails (offline, or a 5xx) the stored copy answers with `stale: true`, and
 * with no copy a network failure gives the `offline` state. 401/403 drop the copy and throw.
 */
export const visitedQuery = () =>
  queryOptions({
    queryKey: ['me', 'visited'],
    queryFn: async (): Promise<VisitedResult> => {
      try {
        const payload = await apiFetch<VisitedPayload>('/me/visited')
        const fetchedAt = new Date().toISOString()
        await db.setMeta(visitedMetaKey, { payload, fetchedAt } satisfies StoredVisited).catch(() => undefined)
        return { payload, fetchedAt, stale: false, offline: false }
      } catch (error) {
        const serverAnswered = error instanceof ApiError
        if (serverAnswered && (error.status === 401 || error.status === 403)) {
          await db.meta.delete(visitedMetaKey).catch(() => undefined)
          throw error
        }
        const stored = await db.getMeta<unknown>(visitedMetaKey).catch(() => undefined)
        if (isStored(stored)) return { payload: stored.payload, fetchedAt: stored.fetchedAt, stale: true, offline: false }
        if (serverAnswered) throw error
        return { payload: null, fetchedAt: null, stale: false, offline: true }
      }
    },
    networkMode: 'always',
  })
