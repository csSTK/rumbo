import { useMemo } from "react";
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
