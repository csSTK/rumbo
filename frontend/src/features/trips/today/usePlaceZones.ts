import { useMemo } from "react";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import type { Day } from "../api";

/** IANA time zone per place id, read from the local places (they carry it; the Day/Stop shapes do not). */
export function usePlaceZones(days: Day[] | undefined): Map<string, string | null> | undefined {
  const key = useMemo(
    () => [...new Set(days?.flatMap((d) => d.stops.map((s) => s.place_id)))].sort().join(","),
    [days],
  );
  const rows = useLive(async () => {
    const ids = key ? key.split(",") : [];
    return (await db.places.bulkGet(ids)).map((p, i) => [ids[i], (p?.timezone as string | undefined) ?? null] as const);
  }, [key]);
  return useMemo(() => (days && rows ? new Map(rows) : undefined), [days, rows]);
}
