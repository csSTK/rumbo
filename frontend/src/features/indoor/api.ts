import { queryOptions } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { withPlaceName } from '../../shared/places/placeName'

/** Mirrors backend `pois/schemas.py` (`PlaceOut`). */
export interface IndoorPlace {
  id: string
  name: string
  unnamed?: boolean
  longitude: number
  latitude: number
  address: string | null
  country_code: string
  timezone: string
  category: string | null
  /** [min_lon, min_lat, max_lon, max_lat] of an area place, else null. */
  bbox?: [number, number, number, number] | null
}

/** One rainy-day idea: `category` is an indoor category or `cafe`. */
export interface IndoorIdea {
  place: IndoorPlace
  category: string
  distance_m: number
  open_today: 'open' | 'unknown'
  opening_hours: string | null
}

/** Mirrors backend `IndoorIdeasOut`; `anchor` is null (and `ideas` empty) when the day has no place. */
export interface IndoorIdeas {
  anchor: { name: string; longitude: number; latitude: number } | null
  radius_m: number
  ideas: IndoorIdea[]
}

export interface IndoorIdeasResult {
  ideas: IndoorIdeas
  /** ISO time of the fetch the ideas come from when they are the device copy; null for live data. */
  asOf: string | null
}

interface StoredIndoor {
  ideas: IndoorIdeas
  fetchedAt: string
}

/** Dexie `meta` key of one day's copy; `db.clearAll()` (sign-out, 401 wipe) removes it with the rest. */
export const indoorMetaKey = (tripId: string, dayId: string) => `indoor:${tripId}:${dayId}`

const isStored = (value: unknown): value is StoredIndoor =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as StoredIndoor).fetchedAt === 'string' &&
  typeof (value as StoredIndoor).ideas === 'object' &&
  (value as StoredIndoor).ideas !== null &&
  Array.isArray((value as StoredIndoor).ideas.ideas)

/** Unnamed places show their category; the stored copy keeps the server answer. */
const named = (ideas: IndoorIdeas): IndoorIdeas => ({ ...ideas, ideas: ideas.ideas.map((i) => ({ ...i, place: withPlaceName(i.place) })) })

async function readCopy(key: string): Promise<IndoorIdeasResult | null> {
  const stored = await db.getMeta<unknown>(key).catch(() => undefined)
  return isStored(stored) ? { ideas: named(stored.ideas), asOf: stored.fetchedAt } : null
}

/**
 * Indoor ideas for one day. Online it fetches once and keeps the answer with its fetch time in the
 * Dexie `meta` table. Offline it makes no request and returns the day's stored copy with `asOf`
 * (null when there is none). A request that fails without a server answer serves the copy too,
 * else throws; any server error is thrown and 401/403/404 also drop the copy. `rainy` (the
 * caller's decision) gates the query; 429 is not retried (app retry policy). Never synced.
 */
export const indoorIdeasQuery = (tripId: string, dayId: string, rainy = false) =>
  queryOptions({
    queryKey: ['trips', tripId, 'days', dayId, 'indoor-ideas', i18n.language],
    queryFn: async (): Promise<IndoorIdeasResult | null> => {
      const key = indoorMetaKey(tripId, dayId)
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return readCopy(key)
      try {
        const ideas = await apiFetch<IndoorIdeas>(`/trips/${tripId}/days/${dayId}/indoor-ideas`)
        await db.setMeta(key, { ideas, fetchedAt: new Date().toISOString() } satisfies StoredIndoor).catch(() => undefined)
        return { ideas: named(ideas), asOf: null }
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 401 || error.status === 403 || error.status === 404) {
            await db.meta.delete(key).catch(() => undefined)
          }
          throw error
        }
        const copy = await readCopy(key)
        if (copy) return copy
        throw error
      }
    },
    enabled: rainy,
    // A device copy is stale at once so a reconnect refetches it; live data stays fresh for 30 minutes.
    staleTime: (query) => (query.state.data?.asOf ? 0 : 30 * 60 * 1000),
    networkMode: 'always',
    // networkMode 'always' turns the reconnect refetch off by default; only a stale result (a device copy) refetches.
    refetchOnReconnect: true,
  })
