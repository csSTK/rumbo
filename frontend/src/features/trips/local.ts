import type { RumboDb, SyncedRow } from "../../shared/offline/db";
import { enqueueChange, outboxKey } from "../../shared/offline/outbox";
import type { Day, Leg, PlaceBrief, PlaceResult, Stop, StopKind, StopPatch, Trip, TripCreate, TripPatch } from "./api";

/**
 * The trip data as the UI sees it: read from Dexie (what the sync engine keeps in step with the
 * server), written to Dexie plus the outbox, so everything works the same offline and online.
 * Tombstones (`deleted_at`) stay stored for the sync but never show; children of a deleted day
 * or trip are hidden with their parent.
 */

const live = (row: SyncedRow) => !row.deleted_at;
const CURSOR_KEY = "cursor";

/** Most days generated from a date range (a typo like 2026..2062 must not create thousands of rows). */
export const MAX_GENERATED_DAYS = 60;

/** Days a date range covers (inclusive); 1 when either date is missing or the range is invalid. */
function dayCountFor(start: string | null | undefined, end: string | null | undefined): number {
  if (!start || !end) return 1;
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  if (!Number.isFinite(ms) || ms < 0) return 1;
  return Math.min(MAX_GENERATED_DAYS, Math.floor(ms / 86_400_000) + 1);
}

/** Hint shown under the date fields when the range exceeds MAX_GENERATED_DAYS. */
export const DAY_CAP_HINT = `Only the first ${MAX_GENERATED_DAYS} days are created; you can add more days later.`;

/** True when a date range covers more days than MAX_GENERATED_DAYS (only that many are created). */
export function exceedsDayCap(start: string | null | undefined, end: string | null | undefined): boolean {
  if (!start || !end) return false;
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  return Number.isFinite(ms) && Math.floor(ms / 86_400_000) + 1 > MAX_GENERATED_DAYS;
}

function toPlaceBrief(p: SyncedRow): PlaceBrief {
  return {
    id: p.id,
    name: p.name as string,
    longitude: p.longitude as number,
    latitude: p.latitude as number,
    country_code: p.country_code as string,
    timezone: (p.timezone as string | null | undefined) ?? null,
  };
}

export interface TripsState {
  trips: Trip[];
  /** False until the first pull has finished (an empty store then does not mean "no trips"). */
  synced: boolean;
}

function toTrip(row: SyncedRow, role: Trip["role"], destination: PlaceBrief | null = null): Trip {
  const { deleted_at: _tombstone, ...rest } = row;
  const r = rest as unknown as Partial<Trip> & { id: string; version: number };
  return {
    title: "",
    start_date: null,
    end_date: null,
    travel_style: "road_trip",
    vehicle_profile: null,
    max_drive_minutes_per_day: null,
    ev_range_km: null,
    daily_budget_minor: null,
    daily_budget_currency: null,
    cover_image_url: null,
    destination_place_id: null,
    created_at: "",
    updated_at: "",
    ...r,
    destination,
    role,
  };
}

async function roleOf(db: RumboDb, tripId: string): Promise<Trip["role"]> {
  return (await db.memberships.get(tripId))?.role ?? "viewer";
}

/** A local write was refused because the stored role may not make it (the server would refuse it too). */
export class ForbiddenError extends Error {
  constructor(message = "You do not have permission to change this trip.") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/** Throws unless the role stored for the trip (as last synced) may write; `owner` narrows it to owners. */
async function requireRole(db: RumboDb, tripId: string | undefined, needed: "editor" | "owner" = "editor") {
  if (tripId === undefined) return; // nothing to attach the write to; the callers no-op or the server decides
  const role = await roleOf(db, tripId);
  if (role === "owner" || (needed === "editor" && role === "editor")) return;
  throw new ForbiddenError();
}

async function tripOfDay(db: RumboDb, dayId: string): Promise<string | undefined> {
  return (await db.days.get(dayId))?.trip_id as string | undefined;
}

async function tripOfStop(db: RumboDb, stopId: string): Promise<string | undefined> {
  const dayId = (await db.stops.get(stopId))?.day_id as string | undefined;
  return dayId === undefined ? undefined : tripOfDay(db, dayId);
}

/** The server's list order: start date (undated last), newest first within it. */
function byStartThenNewest(a: Trip, b: Trip): number {
  if (a.start_date !== b.start_date) {
    if (a.start_date === null) return 1;
    if (b.start_date === null) return -1;
    return a.start_date < b.start_date ? -1 : 1;
  }
  return a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0;
}

async function destinationsOf(db: RumboDb, rows: SyncedRow[]): Promise<Map<string, PlaceBrief>> {
  const ids = [...new Set(rows.map((r) => r.destination_place_id as string | null | undefined))].filter(
    (id): id is string => typeof id === "string",
  );
  const places = (await db.places.bulkGet(ids)).filter((p): p is SyncedRow => p !== undefined && live(p));
  return new Map(places.map((p) => [p.id, toPlaceBrief(p)]));
}

export async function readTrips(db: RumboDb): Promise<TripsState> {
  const rows = (await db.trips.toArray()).filter(live);
  const roles = new Map((await db.memberships.toArray()).map((m) => [m.trip_id, m.role]));
  const destinations = await destinationsOf(db, rows);
  const trips = rows
    .map((r) => toTrip(r, roles.get(r.id) ?? "viewer", destinations.get(r.destination_place_id as string) ?? null))
    .sort(byStartThenNewest);
  return { trips, synced: (await db.getMeta(CURSOR_KEY)) !== undefined };
}

export async function readTrip(
  db: RumboDb,
  id: string,
): Promise<{ trip: Trip | null; synced: boolean }> {
  const row = await db.trips.get(id);
  const synced = (await db.getMeta(CURSOR_KEY)) !== undefined;
  if (!row || !live(row)) return { trip: null, synced };
  const destination = (await destinationsOf(db, [row])).get(row.destination_place_id as string) ?? null;
  return { trip: toTrip(row, await roleOf(db, id), destination), synced };
}

export async function readDays(db: RumboDb, tripId: string): Promise<Day[]> {
  const trip = await db.trips.get(tripId);
  if (!trip || !live(trip)) return [];
  const days = (await db.days.where("trip_id").equals(tripId).toArray())
    .filter(live)
    .sort((a, b) => (a.position as number) - (b.position as number));
  const stopRows = (await db.stops.where("day_id").anyOf(days.map((d) => d.id)).toArray()).filter(live);
  const places = new Map(
    (await db.places.bulkGet([...new Set(stopRows.map((s) => s.place_id as string))]))
      .filter((p): p is SyncedRow => p !== undefined)
      .map((p) => [p.id, p]),
  );
  return days.map((d): Day => {
    const stops = stopRows
      .filter((s) => s.day_id === d.id && places.has(s.place_id as string))
      .sort((a, b) => (a.position as number) - (b.position as number))
      .map((s): Stop => {
        const p = places.get(s.place_id as string)!;
        return {
          ...(s as unknown as Stop),
          place: toPlaceBrief(p),
        };
      });
    return {
      id: d.id,
      trip_id: tripId,
      position: d.position as number,
      title: (d.title as string | null) ?? null,
      notes: (d.notes as string | null) ?? null,
      overnight_stop_id: (d.overnight_stop_id as string | null) ?? null,
      version: d.version,
      stops,
    };
  });
}

/** Computed legs between stops that still exist; the server derives them, they arrive by sync. */
export async function readLegs(db: RumboDb, tripId: string): Promise<Leg[]> {
  const days = await readDays(db, tripId);
  const stopIds = new Set(days.flatMap((d) => d.stops.map((s) => s.id)));
  return (await db.route_legs.where("trip_id").equals(tripId).toArray())
    .filter(live)
    .filter((l) => stopIds.has(l.from_stop_id as string) && stopIds.has(l.to_stop_id as string))
    .map((l) => ({
      id: l.id,
      from_stop_id: l.from_stop_id as string,
      to_stop_id: l.to_stop_id as string,
      status: "computed" as const,
      mode: l.mode as string,
      distance_m: l.distance_m as number,
      duration_s: l.duration_s as number,
      geometry: (l.geometry as [number, number][] | null) ?? null,
      toll_countries: (l.toll_countries as string[]) ?? [],
    }));
}

// ---- writes ------------------------------------------------------------------------------

export async function writeCreateTrip(db: RumboDb, body: TripCreate): Promise<void> {
  const { id, ...data } = body;
  await db.memberships.put({ trip_id: id, role: "owner" });
  // created_at is server-owned (ignored on push); the local stamp orders the list until the sync returns the real one.
  await enqueueChange(db, "trips", id, { ...data, created_at: new Date().toISOString() });
}

async function liveDays(db: RumboDb, tripId: string): Promise<SyncedRow[]> {
  return (await db.days.where("trip_id").equals(tripId).toArray()).filter(live);
}

async function liveStops(db: RumboDb, dayId: string): Promise<SyncedRow[]> {
  return (await db.stops.where("day_id").equals(dayId).toArray())
    .filter(live)
    .sort((a, b) => (a.position as number) - (b.position as number));
}

/** Appends a day; returns its id. */
export async function writeCreateDay(db: RumboDb, tripId: string): Promise<string> {
  await requireRole(db, tripId);
  return addDay(db, tripId);
}

async function addDay(db: RumboDb, tripId: string): Promise<string> {
  const id = crypto.randomUUID();
  const position = (await liveDays(db, tripId)).length;
  await enqueueChange(db, "days", id, {
    trip_id: tripId,
    position,
    title: null,
    notes: null,
    overnight_stop_id: null,
  });
  return id;
}

/**
 * Appends a stop for a place found through search. The place exists on the server already, so it
 * is only cached here (not queued).
 */
export async function writeAddStop(
  db: RumboDb,
  dayId: string,
  place: PlaceResult,
  kind: StopKind = "other",
): Promise<string> {
  await requireRole(db, await tripOfDay(db, dayId));
  return addStop(db, dayId, place, kind);
}

/** Caches a searched place locally; it exists on the server already, so it is not queued. */
async function cachePlace(db: RumboDb, place: PlaceResult): Promise<void> {
  if (await db.places.get(place.id)) return;
  await db.places.put({
    id: place.id,
    version: 1,
    name: place.name,
    longitude: place.longitude,
    latitude: place.latitude,
    address: place.address,
    country_code: place.country_code,
    timezone: place.timezone,
    category: place.category,
    deleted_at: null,
  });
}

async function addStop(db: RumboDb, dayId: string, place: PlaceResult, kind: StopKind): Promise<string> {
  const id = crypto.randomUUID();
  const position = (await liveStops(db, dayId)).length;
  await cachePlace(db, place);
  await enqueueChange(db, "stops", id, {
    day_id: dayId,
    place_id: place.id,
    position,
    kind,
    planned_arrival: null,
    planned_departure: null,
    duration_minutes: null,
    notes: null,
    source: "manual", // the server owns this column and ignores it
  });
  return id;
}

/**
 * Creates a trip. The picked place becomes its destination (cached locally, not queued: it came from
 * search and exists on the server), one day is created per date in the range (one without dates,
 * at most MAX_GENERATED_DAYS), and the place is also Day 1's first stop unless it is a city trip
 * (there the destination is the city, not a stop). Queued in order trip, days, stop.
 */
export async function writeCreateTripWithDestination(
  db: RumboDb,
  body: TripCreate,
  place: PlaceResult | null,
): Promise<void> {
  // One transaction: a failed write leaves nothing behind, so a retry with the same id is safe.
  // The role guards are skipped: the trip is new and this device is its owner. (The guards are
  // async helpers; awaiting them inside this transaction commits it too early in real IndexedDB.)
  await db.transaction("rw", [...db.tables], async () => {
    if (place) await cachePlace(db, place);
    await writeCreateTrip(db, place ? { ...body, destination_place_id: place.id } : body);
    const count = dayCountFor(body.start_date, body.end_date);
    let firstDay: string | null = null;
    for (let i = 0; i < count; i++) {
      const dayId = await addDay(db, body.id);
      firstDay ??= dayId;
    }
    if (place && body.travel_style !== "city_trip" && firstDay) await addStop(db, firstDay, place, "other");
  });
}

/** Writes fields of a stop; `position` reorders within the day (neighbours shift like on the server). */
export async function writePatchStop(db: RumboDb, stopId: string, patch: StopPatch): Promise<void> {
  await requireRole(db, await tripOfStop(db, stopId));
  const stop = await db.stops.get(stopId);
  if (!stop || !live(stop)) return;
  const { position, ...fields } = patch;
  if (position !== undefined) {
    // Only the moved stop is queued: the server renumbers the others itself.
    const order = (await liveStops(db, stop.day_id as string)).filter((s) => s.id !== stopId);
    const at = Math.max(0, Math.min(position, order.length));
    order.splice(at, 0, stop);
    for (const [i, s] of order.entries()) {
      if (s.id !== stopId && s.position !== i) await db.stops.update(s.id, { position: i });
    }
    await enqueueChange(db, "stops", stopId, { ...fields, position: at });
  } else {
    await enqueueChange(db, "stops", stopId, fields);
  }
}

/** Removes a stop (tombstone), closes the gap and clears the day's overnight stop if it was this one. */
export async function writeDeleteStop(db: RumboDb, stopId: string): Promise<void> {
  await requireRole(db, await tripOfStop(db, stopId));
  const stop = await db.stops.get(stopId);
  if (!stop) return;
  const dayId = stop.day_id as string;
  await enqueueChange(db, "stops", stopId, {}, { deleted: true });
  const rest = await liveStops(db, dayId);
  for (const [i, s] of rest.entries()) {
    if (s.position !== i) await db.stops.update(s.id, { position: i });
  }
  const day = await db.days.get(dayId);
  if (day?.overnight_stop_id === stopId) await db.days.update(dayId, { overnight_stop_id: null });
}

/** Writes the changed trip fields (only those; the server bumps legs when the vehicle changes). */
export async function writePatchTrip(db: RumboDb, tripId: string, patch: TripPatch): Promise<void> {
  await requireRole(db, tripId);
  const trip = await db.trips.get(tripId);
  if (!trip || !live(trip)) return;
  const storedStart = (trip.start_date as string | null | undefined) ?? null;
  const storedEnd = (trip.end_date as string | null | undefined) ?? null;
  const changes: TripPatch = { ...patch };
  // Like the server: moving the start without sending an end shifts the end by the same amount.
  if ("start_date" in changes && !("end_date" in changes) && changes.start_date && storedStart && storedEnd) {
    const delta = Date.parse(`${changes.start_date}T00:00:00Z`) - Date.parse(`${storedStart}T00:00:00Z`);
    if (Number.isFinite(delta)) {
      changes.end_date = new Date(Date.parse(`${storedEnd}T00:00:00Z`) + delta).toISOString().slice(0, 10);
    }
  }
  await db.transaction("rw", [...db.tables], async () => {
    await enqueueChange(db, "trips", tripId, changes);
    // Longer date range: append the missing empty days. Shorter ranges never delete days.
    if ("start_date" in changes || "end_date" in changes) {
      const start = "start_date" in changes ? changes.start_date : storedStart;
      const end = "end_date" in changes ? changes.end_date : storedEnd;
      const missing = dayCountFor(start, end) - (await liveDays(db, tripId)).length;
      for (let i = 0; i < missing; i++) await addDay(db, tripId);
    }
  });
}

/**
 * Like writePatchTrip, for a patch that sets `destination_place_id`: the picked search place is
 * cached locally first (not queued; the server only accepts shared-cache search places) so
 * readTrip can join it. `place` is null when the destination is cleared.
 */
export async function writePatchTripWithDestination(
  db: RumboDb,
  tripId: string,
  patch: TripPatch,
  place: PlaceResult | null,
): Promise<void> {
  if (place) await cachePlace(db, place);
  await writePatchTrip(db, tripId, patch);
}

/** Deletes a trip (tombstone; the server only accepts it from an owner). Days and stops hide with it. */
export async function writeDeleteTrip(db: RumboDb, tripId: string): Promise<void> {
  await requireRole(db, tripId, "owner");
  await enqueueChange(db, "trips", tripId, {}, { deleted: true });
}

/** Moves a day to `position`; only the moved day is queued, the server renumbers the others. */
export async function writeMoveDay(db: RumboDb, dayId: string, position: number): Promise<void> {
  await requireRole(db, await tripOfDay(db, dayId));
  const day = await db.days.get(dayId);
  if (!day || !live(day)) return;
  const order = (await liveDays(db, day.trip_id as string))
    .filter((d) => d.id !== dayId)
    .sort((a, b) => (a.position as number) - (b.position as number));
  const at = Math.max(0, Math.min(position, order.length));
  order.splice(at, 0, day);
  for (const [i, d] of order.entries()) {
    if (d.id !== dayId && d.position !== i) await db.days.update(d.id, { position: i });
  }
  await enqueueChange(db, "days", dayId, { position: at });
}

/** Deletes a day (tombstone) and closes the position gap. Its stops hide with it. */
export async function writeDeleteDay(db: RumboDb, dayId: string): Promise<void> {
  await requireRole(db, await tripOfDay(db, dayId));
  const day = await db.days.get(dayId);
  if (!day) return;
  // Stops the server never saw must not be pushed into a day that is gone.
  for (const stop of await liveStops(db, dayId)) {
    const queuedStop = await db.outbox.get(outboxKey("stops", stop.id));
    if (queuedStop && queuedStop.base_version === null) {
      await enqueueChange(db, "stops", stop.id, {}, { deleted: true });
    }
  }
  await enqueueChange(db, "days", dayId, {}, { deleted: true });
  const rest = (await liveDays(db, day.trip_id as string)).sort(
    (a, b) => (a.position as number) - (b.position as number),
  );
  for (const [i, d] of rest.entries()) {
    if (d.position !== i) await db.days.update(d.id, { position: i });
  }
}
