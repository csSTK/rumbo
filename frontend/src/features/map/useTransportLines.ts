import { placeNameOfRow } from "../../shared/places/placeName";
import { useMemo } from 'react'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { useBookings } from '../bookings/hooks'
import { isTransport } from '../bookings/transport'
import type { Day, Trip } from '../trips/api'
import { transportLines, type TransportLine, type TransportPlaceCoord } from './transportLines'

const NONE: TransportLine[] = []

/**
 * The transport bookings of a trip as map lines, from the local store (works offline): those touching
 * `selected` day, or all of them when no day is selected.
 */
export function useTransportLines(
  tripId: string,
  trip: Pick<Trip, 'start_date'> | undefined,
  selected: Pick<Day, 'position'> | null,
): TransportLine[] {
  const bookings = useBookings(tripId)
  const ids = useMemo(
    () => [...new Set((bookings ?? []).filter(isTransport).flatMap((b) => [b.start_place_id, b.end_place_id]).filter((id): id is string => !!id))],
    [bookings],
  )
  const places = useLive(async () => {
    const rows = await db.places.bulkGet(ids)
    return new Map(
      rows.flatMap((p): [string, TransportPlaceCoord][] =>
        p && !p.deleted_at
          ? [[p.id, { name: placeNameOfRow(p), longitude: p.longitude as number, latitude: p.latitude as number, timezone: (p.timezone as string | null | undefined) ?? null }]]
          : [],
      ),
    )
  }, [ids])
  return useMemo(
    () => (bookings && places && trip ? transportLines(bookings, places, trip, selected) : NONE),
    [bookings, places, trip, selected],
  )
}
