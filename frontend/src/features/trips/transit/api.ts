import { queryOptions, useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { ApiError, apiFetch } from '../../../shared/api/apiFetch'
import { db, type RumboDb } from '../../../shared/offline/db'
import { useLive } from '../../../shared/offline/useLive'
import { authConfigQuery } from '../../auth/api'
import { zonedToUtc } from '../day/localTime'

/** One walking or public-transport section of a plan (mirrors the backend TransitPartOut). */
export interface TransitPart {
  mode: 'walk' | 'transit'
  from_name: string | null
  to_name: string | null
  departure: string
  arrival: string
  duration_s: number
  distance_m?: number | null
  line_short_name?: string | null
  line_name?: string | null
  transit_mode?: 'bus' | 'tram' | 'subway' | 'rail' | 'ferry' | 'other' | null
  headsign?: string | null
}

/** A public-transport plan between two stops (mirrors the backend TransitPlanOut). */
export interface TransitPlan {
  status: 'ok' | 'no_plan'
  departure?: string | null
  arrival?: string | null
  duration_s?: number | null
  transfers?: number | null
  parts?: TransitPart[] | null
  sources_url: string
}

/** The plan as the query returns it: the requested time, when it was fetched and whether it is the stored copy. */
export type CachedTransitPlan = TransitPlan & { at: string; fetchedAt: string; fromCache?: boolean }

export const DEFAULT_TRANSIT_TIME = '09:00'

const legSuffix = (tripId: string, fromStopId: string, toStopId: string) => `${tripId}:${fromStopId}:${toStopId}`
export const transitMetaKey = (tripId: string, fromStopId: string, toStopId: string) =>
  `transit:${legSuffix(tripId, fromStopId, toStopId)}`
export const transitTimeMetaKey = (tripId: string, fromStopId: string, toStopId: string) =>
  `transitTime:${legSuffix(tripId, fromStopId, toStopId)}`

/**
 * The plan for one leg. Online only; the last plan per leg is kept in the local store (never synced).
 * When the network is unreachable the stored copy answers, flagged `fromCache`. A server answer
 * (ApiError, e.g. 429/503) is surfaced and never replaced by the copy.
 */
export const transitPlanQuery = (tripId: string, fromStopId: string, toStopId: string, at: string) =>
  queryOptions({
    queryKey: ['transit', tripId, fromStopId, toStopId, at],
    queryFn: async (): Promise<CachedTransitPlan> => {
      const key = transitMetaKey(tripId, fromStopId, toStopId)
      const params = new URLSearchParams({ from_stop: fromStopId, to_stop: toStopId, at })
      try {
        const plan = await apiFetch<TransitPlan>(`/trips/${tripId}/transit?${params}`)
        const data: CachedTransitPlan = { ...plan, at, fetchedAt: new Date().toISOString() }
        try {
          await db.setMeta(key, data)
        } catch {
          // storage unavailable: the fresh answer still counts
        }
        return data
      } catch (error) {
        if (error instanceof ApiError) throw error
        const stored = await db.getMeta<CachedTransitPlan>(key).catch(() => undefined)
        if (stored) return { ...stored, fromCache: true }
        throw error
      }
    },
    retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
    gcTime: Infinity,
    networkMode: 'always',
  })

/** ISO 8601 offset ("+02:00") of a zone at a UTC instant. */
function offsetString(instant: Date, zone: string): string {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(instant)
    .find((p) => p.type === 'timeZoneName')?.value
  const m = /GMT([+-]\d{2}:\d{2})/.exec(name ?? '')
  return m ? m[1]! : '+00:00'
}

function deviceOffsetString(instant: Date): string {
  const min = -instant.getTimezoneOffset()
  const abs = Math.abs(min)
  return `${min < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}

/**
 * Wall-clock date ("YYYY-MM-DD") and time ("HH:MM") in the start place's zone as an ISO string with that
 * zone's offset; the device zone when the zone is missing or unknown. Null for a malformed date or time.
 */
export function departureFor(date: string, time: string, zone: string | null | undefined): string | null {
  const utc = zonedToUtc(date, time, zone)
  if (!utc) return null
  const instant = new Date(utc)
  let offset: string
  try {
    offset = zone ? offsetString(instant, zone) : deviceOffsetString(instant)
  } catch {
    offset = deviceOffsetString(instant)
  }
  const sign = offset[0] === '-' ? -1 : 1
  const ms = sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6))) * 60000
  return `${new Date(instant.getTime() + ms).toISOString().slice(0, 16)}:00${offset}`
}

/** The time picked for a leg ("HH:MM", device-local, not synced); 09:00 until one is picked. */
export async function readTransitTime(tripId: string, fromStopId: string, toStopId: string): Promise<string> {
  const stored = await db.getMeta<string>(transitTimeMetaKey(tripId, fromStopId, toStopId)).catch(() => undefined)
  return typeof stored === 'string' && /^\d{2}:\d{2}$/.test(stored) ? stored : DEFAULT_TRANSIT_TIME
}

export async function writeTransitTime(tripId: string, fromStopId: string, toStopId: string, time: string): Promise<void> {
  await db.setMeta(transitTimeMetaKey(tripId, fromStopId, toStopId), time)
}

/**
 * Deletes the stored plans and picked times of the legs that no longer belong on this device: legs of a trip in
 * `tripIds`, and legs whose from or to stop is deleted (a tombstone in the store, or in `deletedStopIds`).
 * Called inside the sync pull transaction on the store that pull writes, so it sees the rows that pull just stored.
 */
export async function purgeTransitMeta(
  store: RumboDb,
  tripIds: ReadonlySet<string>,
  deletedStopIds: ReadonlySet<string>,
): Promise<void> {
  const keys = (await store.meta.where('key').startsWith('transit').primaryKeys()).map(String)
  // Keys are `transit:<trip>:<from>:<to>` and `transitTime:<trip>:<from>:<to>`; ids are UUIDs, so no colon inside one.
  const legs = keys
    .filter((key) => /^transit(Time)?:/.test(key))
    .map((key) => {
      const [, trip = '', from = '', to = ''] = key.split(':')
      return { key, trip, from, to }
    })
  if (legs.length === 0) return
  const stopIds = [...new Set(legs.flatMap((leg) => [leg.from, leg.to]))]
  const tombstoned = new Set(
    (await store.stops.bulkGet(stopIds)).flatMap((stop, i) => (stop?.deleted_at ? [stopIds[i]!] : [])),
  )
  const deleted = (id: string) => deletedStopIds.has(id) || tombstoned.has(id)
  const doomed = legs.filter((leg) => tripIds.has(leg.trip) || deleted(leg.from) || deleted(leg.to)).map((leg) => leg.key)
  if (doomed.length > 0) await store.meta.bulkDelete(doomed)
}

/** Meta key of the last loaded transit availability (so a cold start offline still offers the stored plans). */
export const transitConfigMetaKey = 'transitConfig'

interface TransitConfig {
  transit_plans: boolean
  transit_sources_url: string
}

/**
 * Whether the server offers transit plans, and the attribution link to show with them. The last loaded
 * answer is kept on the device and used while the config cannot be loaded (offline, failed request).
 */
export function useTransitAvailable(): { available: boolean; sourcesUrl: string } {
  const { data } = useQuery(authConfigQuery)
  const stored = useLive(() => db.getMeta<TransitConfig>(transitConfigMetaKey).catch(() => undefined), [])
  const plans = data?.transit_plans === true
  const url = data?.transit_sources_url ?? ''
  useEffect(() => {
    if (data) void db.setMeta(transitConfigMetaKey, { transit_plans: plans, transit_sources_url: url }).catch(() => undefined)
  }, [data, plans, url])
  if (data) return { available: plans, sourcesUrl: url }
  // No answer yet, failed or offline: the stored one (also while a retry runs, so the UI does not flicker).
  if (stored) return { available: stored.transit_plans === true, sourcesUrl: stored.transit_sources_url ?? '' }
  return { available: false, sourcesUrl: '' }
}

/** The plan stored on the device for a leg (never fetches), flagged `fromCache`; undefined when there is none. */
export function useStoredTransitPlan(tripId: string, fromStopId: string, toStopId: string): CachedTransitPlan | undefined {
  const stored = useLive(
    () => db.getMeta<CachedTransitPlan>(transitMetaKey(tripId, fromStopId, toStopId)).catch(() => undefined),
    [tripId, fromStopId, toStopId],
  )
  return stored ? { ...stored, fromCache: true } : undefined
}
