import { db } from "../../shared/offline/db";
import { heldIds } from "../../shared/offline/held";
import { useLive } from "../../shared/offline/useLive";
import type { Day, Leg, Lodging, OriginLeg, Stay, Trip } from "./api";
import { type DayAbsence, readAbsences, readDays, readLegs, readLodgings, readOriginLegs, readStays, readTrip, readTrips } from "./local";

/** Trips on this device (what sync has stored plus local edits). */
export function useTrips(): { data: Trip[] | undefined; isPending: boolean } {
  const state = useLive(() => readTrips(db), []);
  // Before the first pull an empty store only means "not loaded yet".
  const pending = !state || (!state.synced && state.trips.length === 0);
  return { data: pending ? undefined : state.trips, isPending: pending };
}

/** One trip; `missing` when it is not on this device (deleted, no access, or never synced). */
export function useTrip(id: string): { data: Trip | undefined; isPending: boolean; missing: boolean } {
  const state = useLive(() => readTrip(db, id), [id]);
  const pending = !state || (state.trip === null && !state.synced);
  return {
    data: state?.trip ?? undefined,
    isPending: pending,
    missing: !pending && state.trip === null,
  };
}

/** Owners and editors may change a trip; viewers (and a trip not loaded yet) may not. */
export function canEditTrip(trip: Pick<Trip, "role"> | undefined): boolean {
  return trip !== undefined && trip.role !== "viewer";
}

/** Whether the current member may edit the trip (false until it is loaded). */
export function useCanEdit(tripId: string): boolean {
  return canEditTrip(useTrip(tripId).data);
}

export function useDays(tripId: string): Day[] | undefined {
  return useLive(() => readDays(db, tripId), [tripId]);
}

/** The trip's stays (nights per place) from this device, in trip order. */
export function useStays(tripId: string): Stay[] | undefined {
  return useLive(() => readStays(db, tripId), [tripId]);
}

/** The trip's lodgings (places to sleep) from this device, in trip order. */
export function useLodgings(tripId: string): Lodging[] | undefined {
  return useLive(() => readLodgings(db, tripId), [tripId]);
}

export function useLegs(tripId: string): Leg[] | undefined {
  return useLive(() => readLegs(db, tripId), [tripId]);
}

/** The legs between the trip origin and its first/last stop (origin legs), live from the local store. */
export function useOriginLegs(tripId: string): OriginLeg[] | undefined {
  return useLive(() => readOriginLegs(db, tripId), [tripId]);
}

/** Number of local changes not yet confirmed by the server. Kept refused creates never will be and do not count. */
export function usePendingChanges(): number | undefined {
  return useLive(() => db.outbox.toArray().then((all) => all.filter((e) => !e.refused).length), []);
}

/** Local changes the sync engine will push now: not quarantined, not a conflict, not held behind a quarantined create. */
export function useSyncablePendingChanges(): number | undefined {
  return useLive(
    () =>
      db.outbox.toArray().then((all) => {
        const held = heldIds(all);
        return all.filter((e) => !e.quarantined && !e.conflict && !held.has(e.id)).length;
      }),
    [],
  );
}

/** Who skips which day, from this device (works offline). */
export function useAbsences(tripId: string): DayAbsence[] | undefined {
  return useLive(() => readAbsences(db, tripId), [tripId]);
}
