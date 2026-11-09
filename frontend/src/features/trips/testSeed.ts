import { db, type SyncedRow } from "../../shared/offline/db";

/** A day the way the (nested) API used to return it; `seedItinerary` stores it as synced rows. */
export interface SeedStop {
  id: string;
  position: number;
  place_id: string;
  place: { id: string; name: string; longitude: number; latitude: number; country_code: string };
  kind: string;
  planned_arrival: string | null;
  planned_departure: string | null;
  duration_minutes: number | null;
  notes: string | null;
  source: string;
  version: number;
}

export interface SeedDay {
  id: string;
  trip_id: string;
  position: number;
  title: string | null;
  notes: string | null;
  overnight_stop_id: string | null;
  version: number;
  stops: SeedStop[];
}

/** Replaces the local store with a trip (and its role), days with stops, places and legs, as after a pull. */
export async function seedItinerary(
  trip: Record<string, unknown> & { id: string },
  role: "owner" | "editor" | "viewer",
  days: SeedDay[],
  legs: Record<string, unknown>[] = [],
): Promise<void> {
  await db.clearAll();
  await db.setMeta("cursor", "c0");
  const { role: _role, ...tripRow } = trip;
  await db.trips.put({ version: 1, deleted_at: null, ...tripRow } as SyncedRow);
  await db.memberships.put({ trip_id: trip.id, role });
  for (const { stops, ...day } of days) {
    await db.days.put({ deleted_at: null, ...day } as SyncedRow);
    for (const { place, ...stop } of stops) {
      await db.places.put({ version: 1, deleted_at: null, ...place } as SyncedRow);
      await db.stops.put({ deleted_at: null, ...stop, day_id: day.id } as SyncedRow);
    }
  }
  for (const [i, leg] of legs.entries()) {
    await db.route_legs.put({
      id: `leg-${i}`,
      version: 1,
      deleted_at: null,
      trip_id: trip.id,
      ...leg,
    } as SyncedRow);
  }
}
