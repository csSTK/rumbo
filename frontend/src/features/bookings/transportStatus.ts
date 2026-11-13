import { db } from '../../shared/offline/db'
import type { SyncedRow } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Booking } from './api'

/** The server-written live status of a train, bus, ferry or flight booking (pull-only, see `transport_status`). */
export interface TransportStatus extends SyncedRow {
  booking_id: string
  trip_id: string
  status: 'scheduled' | 'on_time' | 'delayed' | 'cancelled' | 'departed' | 'arrived' | 'diverted' | 'unknown'
  delay_minutes: number | null
  departure_platform: string | null
  arrival_platform: string | null
  expected_departure: string | null
  expected_arrival: string | null
  fetched_at: string
}

export type StatusTone = 'ok' | 'warn' | 'bad' | 'neutral'

export interface StatusView {
  kind: 'on_time' | 'delayed' | 'cancelled' | 'departed' | 'arrived' | 'diverted' | null
  tone: StatusTone
  minutes: number | null
  /** Expected departure platform (none once cancelled or arrived). */
  platform: string | null
  /** The expected platform differs from the one on the booking. */
  platformChanged: boolean
}

const live = (row: SyncedRow) => !row.deleted_at

const KINDS: Partial<Record<TransportStatus['status'], { kind: NonNullable<StatusView['kind']>; tone: StatusTone }>> = {
  on_time: { kind: 'on_time', tone: 'ok' },
  delayed: { kind: 'delayed', tone: 'warn' },
  cancelled: { kind: 'cancelled', tone: 'bad' },
  departed: { kind: 'departed', tone: 'neutral' },
  arrived: { kind: 'arrived', tone: 'neutral' },
  diverted: { kind: 'diverted', tone: 'warn' },
}

/** What to show for a status; `null` when there is nothing worth a badge (scheduled, unknown, no platform). */
export function describeTransportStatus(row: TransportStatus, booking: Booking): StatusView | null {
  const known = KINDS[row.status]
  const showPlatform = row.status !== 'cancelled' && row.status !== 'arrived'
  const platform = showPlatform && row.departure_platform?.trim() ? row.departure_platform.trim() : null
  if (!known && !platform) return null
  const planned = booking.details?.platform
  const platformChanged = platform !== null && typeof planned === 'string' && planned.trim() !== '' && planned.trim() !== platform
  return {
    kind: known?.kind ?? null,
    tone: known?.tone ?? 'neutral',
    minutes: known?.kind === 'delayed' && row.delay_minutes && row.delay_minutes > 0 ? row.delay_minutes : null,
    platform,
    platformChanged,
  }
}

/** Live status rows of a trip by booking id (tombstones hidden). */
export function useTransportStatuses(tripId: string): Map<string, TransportStatus> | undefined {
  return useLive(async () => {
    const rows = (await db.transport_status.where('trip_id').equals(tripId).toArray()).filter(live)
    return new Map(rows.map((r) => [r.booking_id as string, r as TransportStatus]))
  }, [tripId])
}

/** The live status of one booking, if the server has one. */
export function useTransportStatus(bookingId: string): TransportStatus | undefined {
  return useLive(
    async () => (await db.transport_status.where('booking_id').equals(bookingId).filter(live).first()) as TransportStatus | undefined,
    [bookingId],
  )
}
