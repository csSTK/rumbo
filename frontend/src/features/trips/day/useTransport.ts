import { placeNameOfRow } from "../../../shared/places/placeName";
import { useMemo } from "react";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useBookings } from "../../bookings/hooks";
import { transportForDay, type TransportPlace, type TransportRow } from "../../bookings/transport";
import type { Day, Trip } from "../api";

/** Name and zone per place id from the local place rows (works offline); undefined while loading. */
export function useTransportPlaces(): ReadonlyMap<string, TransportPlace> | undefined {
  return useLive(async () => {
    const rows = await db.places.toArray();
    return new Map(rows.map((p) => [p.id, { name: placeNameOfRow(p), timezone: (p.timezone as string | null | undefined) ?? null }] as const));
  }, []);
}

/** The transport rows of every day (by day id), from the local store; days without transport are absent. */
export function useTransportByDay(tripId: string, trip: Pick<Trip, "start_date"> | undefined, days: Day[]): Map<string, TransportRow[]> {
  const bookings = useBookings(tripId);
  const places = useTransportPlaces();
  return useMemo(() => {
    const out = new Map<string, TransportRow[]>();
    if (!bookings || !places || !trip) return out;
    for (const day of days) {
      const rows = transportForDay(bookings, places, trip, day);
      if (rows.length > 0) out.set(day.id, rows);
    }
    return out;
  }, [bookings, places, trip, days]);
}
