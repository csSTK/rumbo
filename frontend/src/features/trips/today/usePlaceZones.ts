import { useMemo } from "react";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import type { Day } from "../api";

/** IANA time zone per place id, taken from the stops' places (the local days carry it). */
export function usePlaceZones(days: Day[] | undefined): Map<string, string | null> | undefined {
  return useMemo(
    () =>
      days
        ? new Map(days.flatMap((d) => d.stops.map((s) => [s.place_id, s.place.timezone] as const)))
        : undefined,
    [days],
  );
}

/**
 * Whether every stop of these days has its place in the local store and the days already show all of them (stops
 * without a cached place are hidden), so the zones are complete. Undefined while loading.
 */
export function usePlacesSynced(days: Day[] | undefined): boolean | undefined {
  return useLive(async () => {
    if (!days) return undefined;
    const stops = (await db.stops.where("day_id").anyOf(days.map((d) => d.id)).toArray()).filter((s) => !s.deleted_at);
    const places = await db.places.bulkGet([...new Set(stops.map((s) => s.place_id as string))]);
    return places.every((p) => p !== undefined) && days.reduce((n, d) => n + d.stops.length, 0) === stops.length;
  }, [days]);
}
