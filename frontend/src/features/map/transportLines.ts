import { isTransport, transportForDay } from '../bookings/transport'
import type { Booking } from '../bookings/api'
import type { Day, Trip } from '../trips/api'
import { geodesicSegments, greatCirclePoint, type LngLat } from './geodesic'

export type TransportKind = 'flight' | 'train' | 'bus' | 'ferry'

/** A place the transport starts or ends at (a synced place row has more). */
export interface TransportPlaceCoord {
  name: string
  longitude: number
  latitude: number
  timezone?: string | null
}

/** One transport booking drawn on the map. */
export interface TransportLine {
  /** The booking id. */
  id: string
  kind: TransportKind
  /** Flight, train, line or ferry number: the label at the midpoint. */
  number: string | null
  /** Flights: the great-circle arc, split at the antimeridian. Others: one straight segment. */
  segments: LngLat[][]
  mid: LngLat
  from: LngLat
  to: LngLat
}

const NUMBER_KEY: Record<TransportKind, string> = {
  flight: 'flight_number',
  train: 'train_number',
  bus: 'line',
  ferry: 'route_number',
}

function numberOf(b: Booking, kind: TransportKind): string | null {
  const v = b.details?.[NUMBER_KEY[kind]]
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function lineFor(b: Booking, places: ReadonlyMap<string, TransportPlaceCoord>): TransportLine | null {
  if (!isTransport(b) || !b.start_place_id || !b.end_place_id) return null
  const a = places.get(b.start_place_id)
  const z = places.get(b.end_place_id)
  if (!a || !z || (a.longitude === z.longitude && a.latitude === z.latitude)) return null
  const kind = b.type as TransportKind
  const from: LngLat = [a.longitude, a.latitude]
  const to: LngLat = [z.longitude, z.latitude]
  const flight = kind === 'flight'
  return {
    id: b.id,
    kind,
    number: numberOf(b, kind),
    segments: flight ? geodesicSegments(from, to) : [[from, to]],
    mid: flight ? greatCirclePoint(from, to, 0.5) : [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2],
    from,
    to,
  }
}

/**
 * The transport bookings to draw: the ones touching `day` (departing, overnight or arriving on it), or all of
 * them in the overview (`day` null). Needs both places in the local store; a day also needs the booking's times.
 */
export function transportLines(
  bookings: Booking[],
  places: ReadonlyMap<string, TransportPlaceCoord>,
  trip: Pick<Trip, 'start_date'>,
  day: Pick<Day, 'position'> | null,
): TransportLine[] {
  const shown = day
    ? new Set(transportForDay(bookings, places, trip, day).map((r) => r.booking.id))
    : null
  return bookings
    .filter((b) => !shown || shown.has(b.id))
    .flatMap((b) => {
      const line = lineFor(b, places)
      return line ? [line] : []
    })
}

/** The points the map's bounds must include for these lines: both endpoints of each. */
export function transportBounds(lines: TransportLine[]): LngLat[] {
  return lines.flatMap((l) => [l.from, l.to])
}
