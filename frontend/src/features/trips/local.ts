import type { RumboDb, SyncedRow } from "../../shared/offline/db";
import { hideNotesOfTargets } from "../notes/local";
import { enqueueChange, holdAfterDependents, outboxKey } from "../../shared/offline/outbox";
import { transportForDay, type TransportPlace } from "../bookings/transport";
import { readBookings } from "../bookings/local";
import { planStayFill } from "./stayFill";
import type { Bbox, Day, Leg, LezZone, Lodging, OriginLeg, PlaceBrief, PlaceResult, Stay, Stop, StopKind, StopPatch, Trip, TripCreate, TripPatch } from "./api";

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

/** Most nights one stay can have: the backend `Nights` limit (1..365 in itinerary_schemas.py). */
export const MAX_STAY_NIGHTS = 365;

/** True for a whole number of nights the server accepts (1..MAX_STAY_NIGHTS). */
export function isValidStayNights(nights: number): boolean {
  return Number.isInteger(nights) && nights >= 1 && nights <= MAX_STAY_NIGHTS;
}

/** Days a date range covers (inclusive); 1 when either date is missing or the range is invalid. */
function dayCountFor(start: string | null | undefined, end: string | null | undefined): number {
  if (!start || !end) return 1;
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  if (!Number.isFinite(ms) || ms < 0) return 1;
  return Math.min(MAX_GENERATED_DAYS, Math.floor(ms / 86_400_000) + 1);
}

/** True when a date range covers more days than MAX_GENERATED_DAYS (only that many are created). */
export function exceedsDayCap(start: string | null | undefined, end: string | null | undefined): boolean {
  if (!start || !end) return false;
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  return Number.isFinite(ms) && Math.floor(ms / 86_400_000) + 1 > MAX_GENERATED_DAYS;
}

/** A stored bbox as a valid [min_lon, min_lat, max_lon, max_lat], else undefined (rows are untrusted). */
function toBbox(value: unknown): Bbox | undefined {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((v) => Number.isFinite(v))) return undefined;
  const [minLon, minLat, maxLon, maxLat] = value as number[];
  return minLon < maxLon && minLat < maxLat ? [minLon, minLat, maxLon, maxLat] : undefined;
}

/** A place row as the UI's PlaceBrief (shared with the wishlist join). */
export function toPlaceBrief(p: SyncedRow): PlaceBrief {
  const bbox = toBbox(p.bbox);
  return {
    ...(bbox ? { bbox } : {}),
    id: p.id,
    name: p.name as string,
    longitude: p.longitude as number,
    latitude: p.latitude as number,
    country_code: p.country_code as string,
    timezone: (p.timezone as string | null | undefined) ?? null,
    opening_hours: (p.opening_hours as string | null | undefined) ?? null,
  };
}

export interface TripsState {
  trips: Trip[];
  /** False until the first pull has finished (an empty store then does not mean "no trips"). */
  synced: boolean;
}

function toTrip(
  row: SyncedRow,
  role: Trip["role"],
  destination: PlaceBrief | null = null,
  origin: PlaceBrief | null = null,
): Trip {
  const { deleted_at: _tombstone, ...rest } = row;
  const r = rest as unknown as Partial<Trip> & { id: string; version: number };
  return {
    title: "",
    start_date: null,
    end_date: null,
    travel_style: "road_trip",
    vehicle_profile: null,
    vehicle_height_m: null,
    vehicle_width_m: null,
    vehicle_length_m: null,
    vehicle_weight_t: null,
    max_drive_minutes_per_day: null,
    ev_range_km: null,
    daily_budget_minor: null,
    daily_budget_currency: null,
    fuel_consumption_per_100: null,
    fuel_price: null,
    fuel_price_currency: null,
    fuel_price_trip: null,
    fuel_price_rate_date: null,
    currency: "", // unknown until the row is pulled again
    cover_image_url: null,
    destination_place_id: null,
    origin_place_id: null,
    created_at: "",
    updated_at: "",
    ...r,
    destination,
    origin,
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
  assertRole(await roleOf(db, tripId), needed);
}

/** Throws unless an already resolved role may write (the synchronous half of requireRole). */
function assertRole(role: Trip["role"], needed: "editor" | "owner" = "editor"): void {
  if (role === "owner" || (needed === "editor" && role === "editor")) return;
  throw new ForbiddenError();
}

/** The unguarded write steps that may run inside a guarded transaction (the role was checked before it opened). */
export interface TripTx {
  addDay(tripId: string, stayId?: string, at?: number): Promise<string>;
  addStop(dayId: string, place: PlaceResult, kind: StopKind): Promise<string>;
  cachePlace(place: PlaceResult): Promise<void>;
}

/**
 * The way to compose several writes in one transaction. The exported write helpers check the role
 * with an async guard, and awaiting that inside `db.transaction` can commit the transaction early
 * in real IndexedDB (PrematureCommitError; fake-indexeddb hides it). So the role is resolved here,
 * BEFORE the transaction opens, a viewer is refused without writing anything, and `fn` only gets
 * the unguarded steps plus the db. `tripId` undefined skips the check (nothing to attach it to).
 */
export async function guardedTransaction<T>(
  db: RumboDb,
  tripId: string | undefined,
  needed: "editor" | "owner",
  fn: (tx: TripTx) => Promise<T>,
): Promise<T> {
  if (tripId !== undefined) assertRole(await roleOf(db, tripId), needed);
  // `async` on purpose: Dexie only keeps a native async chain inside the transaction when its callback is an async function.
  return db.transaction("rw", [...db.tables], async () =>
    fn({
      addDay: (t, stayId, at) => addDay(db, t, stayId, at),
      addStop: (d, place, kind) => addStop(db, d, place, kind),
      cachePlace: (place) => cachePlace(db, place),
    }),
  );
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

async function destinationsOf(
  db: RumboDb,
  rows: SyncedRow[],
  key: "destination_place_id" | "origin_place_id" = "destination_place_id",
): Promise<Map<string, PlaceBrief>> {
  const ids = [...new Set(rows.map((r) => r[key] as string | null | undefined))].filter(
    (id): id is string => typeof id === "string",
  );
  const places = (await db.places.bulkGet(ids)).filter((p): p is SyncedRow => p !== undefined && live(p));
  return new Map(places.map((p) => [p.id, toPlaceBrief(p)]));
}

export async function readTrips(db: RumboDb): Promise<TripsState> {
  const rows = (await db.trips.toArray()).filter(live);
  const roles = new Map((await db.memberships.toArray()).map((m) => [m.trip_id, m.role]));
  const destinations = await destinationsOf(db, rows);
  const origins = await destinationsOf(db, rows, "origin_place_id");
  const trips = rows
    .map((r) =>
      toTrip(
        r,
        roles.get(r.id) ?? "viewer",
        destinations.get(r.destination_place_id as string) ?? null,
        origins.get(r.origin_place_id as string) ?? null,
      ),
    )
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
  const origin = (await destinationsOf(db, [row], "origin_place_id")).get(row.origin_place_id as string) ?? null;
  return { trip: toTrip(row, await roleOf(db, id), destination, origin), synced };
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
      stay_id: (d.stay_id as string | null | undefined) ?? null,
      lodging_id: (d.lodging_id as string | null | undefined) ?? null,
      version: d.version,
      stops,
    };
  });
}

/** The trip's stays in position order, each with its place and its days (a stay whose place is not cached is hidden). */
export async function readStays(db: RumboDb, tripId: string): Promise<Stay[]> {
  const days = await readDays(db, tripId);
  if (days.length === 0 && !(await db.trips.get(tripId))) return [];
  const rows = (await db.stays.where("trip_id").equals(tripId).toArray())
    .filter(live)
    .sort((a, b) => (a.position as number) - (b.position as number));
  const places = new Map(
    (await db.places.bulkGet(rows.map((s) => s.place_id as string)))
      .filter((p): p is SyncedRow => p !== undefined && live(p))
      .map((p) => [p.id, p]),
  );
  return rows
    .filter((s) => places.has(s.place_id as string))
    .map((s) => ({
      id: s.id,
      trip_id: tripId,
      place_id: s.place_id as string,
      place: toPlaceBrief(places.get(s.place_id as string)!),
      position: s.position as number,
      nights: s.nights as number,
      notes: (s.notes as string | null) ?? null,
      version: s.version,
      days: days.filter((d) => d.stay_id === s.id),
    }));
}

/** The trip's live lodgings (place cached; a lodging whose place is not cached is hidden), each with its live days in trip order, oldest first. */
export async function readLodgings(db: RumboDb, tripId: string): Promise<Lodging[]> {
  const days = await readDays(db, tripId);
  const rows = (await db.lodgings.where("trip_id").equals(tripId).toArray()).filter(live);
  const places = new Map(
    (await db.places.bulkGet(rows.map((l) => l.place_id as string)))
      .filter((p): p is SyncedRow => p !== undefined && live(p))
      .map((p) => [p.id, p]),
  );
  return rows
    .filter((l) => places.has(l.place_id as string))
    .map((l) => ({
      id: l.id,
      trip_id: tripId,
      place_id: l.place_id as string,
      place: toPlaceBrief(places.get(l.place_id as string)!),
      booking_id: (l.booking_id as string | null | undefined) ?? null,
      notes: (l.notes as string | null | undefined) ?? null,
      version: l.version,
      days: days.filter((d) => d.lodging_id === l.id),
    }))
    .filter((l) => l.days.length > 0)
    .sort((a, b) => a.days[0].position - b.days[0].position);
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
      unpaved_m: (l.unpaved_m as number | null | undefined) ?? null,
      has_ferry: (l.has_ferry as boolean | null | undefined) ?? null,
      low_emission_zones: (l.low_emission_zones as LezZone[] | null | undefined) ?? null,
    }));
}

/**
 * The trip's origin legs (home to the first stop, last stop back home), as synced. A leg carries
 * `origin_end` and one stop id (the other end is the trip origin); legs whose stop is gone are hidden.
 */
export async function readOriginLegs(db: RumboDb, tripId: string): Promise<OriginLeg[]> {
  const days = await readDays(db, tripId);
  const stopIds = new Set(days.flatMap((d) => d.stops.map((s) => s.id)));
  return (await db.route_legs.where("trip_id").equals(tripId).toArray())
    .filter(live)
    .flatMap((l): OriginLeg[] => {
      const end = l.origin_end;
      if (end !== "start" && end !== "end") return [];
      const stopId = (end === "start" ? l.to_stop_id : l.from_stop_id) as string | null | undefined;
      if (!stopId || !stopIds.has(stopId)) return [];
      return [
        {
          id: l.id,
          origin_end: end,
          stop_id: stopId,
          mode: (l.mode as string | null | undefined) ?? null,
          distance_m: (l.distance_m as number | null | undefined) ?? null,
          duration_s: (l.duration_s as number | null | undefined) ?? null,
          geometry: (l.geometry as [number, number][] | null | undefined) ?? null,
          unpaved_m: (l.unpaved_m as number | null | undefined) ?? null,
          has_ferry: (l.has_ferry as boolean | null | undefined) ?? null,
          toll_countries: (l.toll_countries as string[] | undefined) ?? [],
          low_emission_zones: (l.low_emission_zones as LezZone[] | null | undefined) ?? null,
        },
      ];
    });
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

async function addDay(db: RumboDb, tripId: string, stayId?: string, at?: number): Promise<string> {
  const id = crypto.randomUUID();
  const position = at ?? (await liveDays(db, tripId)).length;
  await enqueueChange(db, "days", id, {
    trip_id: tripId,
    position,
    title: null,
    notes: null,
    overnight_stop_id: null,
    ...(stayId === undefined ? {} : { stay_id: stayId }),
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
  const bbox = toBbox(place.bbox);
  const existing = await db.places.get(place.id);
  if (existing) {
    // Fill in a missing area only; the row keeps its version so sync never sees a local change.
    if (bbox && !toBbox(existing.bbox)) await db.places.update(place.id, { bbox });
    return;
  }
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
    ...(bbox ? { bbox } : {}),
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
  origin: PlaceResult | null = null,
): Promise<void> {
  // One transaction: a failed write leaves nothing behind, so a retry with the same id is safe.
  // No role check: the trip is new and this device is its owner. The steps are the unguarded ones.
  await guardedTransaction(db, undefined, "owner", async (tx) => {
    if (place) await tx.cachePlace(place);
    if (origin) await tx.cachePlace(origin);
    await writeCreateTrip(db, {
      ...body,
      ...(place ? { destination_place_id: place.id } : {}),
      ...(origin ? { origin_place_id: origin.id } : {}),
    });
    const count = dayCountFor(body.start_date, body.end_date);
    // A city trip with a destination starts as one stay in that city covering the generated days.
    const stayId = place && body.travel_style === "city_trip" ? crypto.randomUUID() : undefined;
    if (place && stayId) {
      await enqueueChange(db, "stays", stayId, {
        trip_id: body.id,
        place_id: place.id,
        position: 0,
        nights: count,
        notes: null,
      });
    }
    let firstDay: string | null = null;
    for (let i = 0; i < count; i++) {
      const dayId = await tx.addDay(body.id, stayId);
      firstDay ??= dayId;
    }
    if (place && body.travel_style !== "city_trip" && firstDay) await tx.addStop(firstDay, place, "other");
  });
}

/** Writes fields of a stop; `position` reorders within the day (neighbours shift like on the server). */
export async function writePatchStop(db: RumboDb, stopId: string, patch: StopPatch): Promise<void> {
  await requireRole(db, await tripOfStop(db, stopId));
  const stop = await db.stops.get(stopId);
  if (!stop || !live(stop)) return;
  const { position, ...fields } = patch;
  if (position !== undefined) {
    // The moved stop and every neighbour whose slot changes are queued with their final position (the push
    // lands them ascending, so it ends in this order however many moves came before it).
    const order = (await liveStops(db, stop.day_id as string)).filter((s) => s.id !== stopId);
    const at = Math.max(0, Math.min(position, order.length));
    order.splice(at, 0, stop);
    await db.transaction("rw", [...db.tables], async () => {
      await enqueueChange(db, "stops", stopId, { ...fields, position: at });
      for (const [i, s] of order.entries()) {
        if (s.id !== stopId && s.position !== i) await enqueueChange(db, "stops", s.id, { position: i });
      }
    });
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
  await hideNotesOfTargets(db, { stopIds: [stopId] });
  await closeGap(db, "stops", await liveStops(db, dayId));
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
    // Longer date range: append the missing empty days. Shorter ranges never delete days.
    const dated = "start_date" in changes || "end_date" in changes;
    const start = "start_date" in changes ? changes.start_date : storedStart;
    const end = "end_date" in changes ? changes.end_date : storedEnd;
    const missing = dated ? dayCountFor(start, end) - (await liveDays(db, tripId)).length : 0;
    const last = dated ? (await liveStays(db, tripId)).at(-1) : undefined;
    // The server rejects a stay above MAX_STAY_NIGHTS (and would drop the whole sync push), so refuse before writing.
    if (missing > 0 && last && !isValidStayNights((last.nights as number) + missing)) {
      throw new RangeError(`A stay needs 1 to ${MAX_STAY_NIGHTS} nights.`);
    }
    await enqueueChange(db, "trips", tripId, changes);
    if (dated) {
      if (missing > 0 && last) {
        // A stay of N nights owns N consecutive days: raise its nights by the appended days.
        await enqueueChange(db, "stays", last.id, { nights: (last.nights as number) + missing });
        await insertStayDays(db, tripId, last, missing);
      }
      else for (let i = 0; i < missing; i++) await addDay(db, tripId);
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
  /** The picked origin ("Start and end"), cached the same way; null when unchanged or cleared. */
  origin: PlaceResult | null = null,
): Promise<void> {
  if (place) await cachePlace(db, place);
  if (origin) await cachePlace(db, origin);
  await writePatchTrip(db, tripId, patch);
}

/** Deletes a trip (tombstone; the server only accepts it from an owner). Days and stops hide with it. */
export async function writeDeleteTrip(db: RumboDb, tripId: string): Promise<void> {
  await requireRole(db, tripId, "owner");
  await enqueueChange(db, "trips", tripId, {}, { deleted: true });
}

/** Lodging ids whose live days are not a gap-free run in `ordered` (a lodging already split is left alone). */
function brokenLodgings(ordered: SyncedRow[]): Set<string> {
  const last = new Map<string, number>();
  const broken = new Set<string>();
  ordered.forEach((d, i) => {
    const id = d.lodging_id;
    if (typeof id !== "string") return;
    const at = last.get(id);
    if (at !== undefined && at !== i - 1) broken.add(id);
    last.set(id, i);
  });
  return broken;
}

/**
 * The stay a day moved to `order` belongs to, so every stay keeps one contiguous block: it keeps its own stay when a
 * neighbour has it (or it is that stay's only day), joins the stay on both sides when it lands inside another stay's
 * block, else the stay before it (the one after at the start), else no stay. Mirror of `stay_after_move` in `itinerary_service.py`.
 */
export function stayAfterMove(order: SyncedRow[], day: SyncedRow): string | null {
  const i = order.findIndex((d) => d.id === day.id);
  const stayOf = (d: SyncedRow | undefined) => (typeof d?.stay_id === "string" ? d.stay_id : null);
  const before = stayOf(order[i - 1]);
  const after = stayOf(order[i + 1]);
  const own = stayOf(day);
  if (before !== null && before === after) return before;
  if (own !== null && (own === before || own === after)) return own;
  if (own === null || !order.some((d) => d.id !== day.id && d.stay_id === own)) return own;
  return before ?? after;
}

/**
 * Moves a day to `position`; the other days are renumbered locally and the server renumbers them itself. A move that
 * breaks a multi-night lodging (the day leaves its run, or lands inside another lodging's run) splits that lodging
 * into consecutive rows like the server does (`lodgings_service.split_lodging_at_gap`): the later runs get a fresh
 * lodging, so nothing the device shows is undone by the sync. The moved day's own lodging goes out together with its
 * position (one step, which keeps every lodging whole); the other days' lodging changes go ahead of it.
 */
export async function writeMoveDay(db: RumboDb, dayId: string, position: number): Promise<void> {
  const tripId = await tripOfDay(db, dayId);
  await requireRole(db, tripId);
  const day = await db.days.get(dayId);
  if (!day || !live(day)) return;
  const order = (await liveDays(db, day.trip_id as string))
    .filter((d) => d.id !== dayId)
    .sort((a, b) => (a.position as number) - (b.position as number));
  const at = Math.max(0, Math.min(position, order.length));
  order.splice(at, 0, day);
  await db.transaction("rw", [...db.tables], async () => {
    const trip = day.trip_id as string;
    const brokenBefore = brokenLodgings(await orderedDays(db, trip));
    const own = (day.stay_id as string | null | undefined) ?? null;
    const joined = stayAfterMove(order, day);
    await enqueueChange(db, "days", dayId, joined === own ? { position: at } : { position: at, stay_id: joined });
    await numberDays(db, order);
    if (joined !== own) await followStayChange(db, trip, dayId, own, joined);
    else await orderStaysByDays(db, trip, order);
    const moves: { day: SyncedRow; lodgingId: string }[] = [];
    const lodgingIds = new Set(order.map((d) => d.lodging_id).filter((l): l is string => typeof l === "string"));
    for (const id of lodgingIds) {
      if (!brokenBefore.has(id)) moves.push(...(await splitLodgingAround(db, trip, id, new Set())));
    }
    for (const m of moves.filter((m) => m.day.id === dayId)) await enqueueChange(db, "days", dayId, { lodging_id: m.lodgingId });
    await moveDaysInOrder(db, trip, moves.filter((m) => m.day.id !== dayId));
  });
}

/**
 * A moved day changed stay: both stays' nights follow their day counts (queued; the server follows the day's `stay_id`
 * to the same numbers), and a stay left without days is deleted like after deleting its last day. The server soft-deletes
 * it with the day's change, so a queued delete of a synced stay waits for that day entry (`after`: run first it would
 * detach the day and conflict with it) and stays held if the day change is refused; a stay never pushed is forgotten.
 */
async function followStayChange(db: RumboDb, tripId: string, dayId: string, from: string | null, to: string | null): Promise<void> {
  const days = await orderedDays(db, tripId);
  const count = (id: string) => days.filter((d) => d.stay_id === id).length;
  const stays = await liveStays(db, tripId);
  if (to) {
    const stay = stays.find((s) => s.id === to);
    if (stay && stay.nights !== count(to)) await enqueueChange(db, "stays", to, { nights: count(to) });
  }
  if (from) {
    const stay = stays.find((s) => s.id === from);
    if (!stay) return;
    if (count(from) > 0) {
      if (stay.nights !== count(from)) await enqueueChange(db, "stays", from, { nights: count(from) });
    } else {
      await enqueueChange(db, "stays", from, {}, { deleted: true });
      const queued = await db.outbox.get(outboxKey("stays", from));
      if (queued) await db.outbox.update(queued.key, { after: [outboxKey("days", dayId)] });
      for (const [i, s] of stays.filter((s) => s.id !== from).entries()) if (s.position !== i) await db.stays.update(s.id, { position: i });
    }
  }
}

/** A stay moved with its only day: stay order follows the day order again (queued like a stay move; skipped while a stay has no days). */
async function orderStaysByDays(db: RumboDb, tripId: string, order: SyncedRow[]): Promise<void> {
  const stays = await liveStays(db, tripId);
  const first = new Map<string, number>();
  order.forEach((d, i) => {
    if (typeof d.stay_id === "string" && !first.has(d.stay_id)) first.set(d.stay_id, i);
  });
  if (stays.length < 2 || stays.some((s) => !first.has(s.id))) return;
  const sorted = [...stays].sort((a, b) => first.get(a.id)! - first.get(b.id)!);
  if (sorted.some((s, i) => s.id !== stays[i].id)) await numberStays(db, sorted);
}

/** Sets (or clears, with null/blank) a day's title; the title is trimmed and capped at the server's 200 characters. */
export async function writeSetDayTitle(db: RumboDb, dayId: string, title: string | null): Promise<void> {
  await requireRole(db, await tripOfDay(db, dayId));
  const day = await db.days.get(dayId);
  if (!day || !live(day)) return;
  const clean = title?.trim().slice(0, 200) || null;
  if ((day.title ?? null) === clean) return;
  await enqueueChange(db, "days", dayId, { title: clean });
}

/** Deletes a day (tombstone) and closes the position gap. Its stops hide with it. */
export async function writeDeleteDay(db: RumboDb, dayId: string): Promise<void> {
  await requireRole(db, await tripOfDay(db, dayId));
  const day = await db.days.get(dayId);
  if (!day) return;
  await db.transaction("rw", [...db.tables], async () => {
    const tripId = day.trip_id as string;
    const wasLast = (await liveDays(db, tripId)).every(
      (d) => d.id === dayId || (d.position as number) < (day.position as number),
    );
    await removeDay(db, dayId);
    const rest = (await liveDays(db, tripId)).sort((a, b) => (a.position as number) - (b.position as number));
    await closeGap(db, "days", rest);
    // A stay of N nights owns N days: its nights follow, and a stay left without days goes too.
    const stay = day.stay_id ? await db.stays.get(day.stay_id as string) : undefined;
    if (stay && live(stay)) {
      const left = rest.filter((d) => d.stay_id === stay.id).length;
      if (left > 0) {
        await enqueueChange(db, "stays", stay.id, { nights: left });
      } else {
        await enqueueChange(db, "stays", stay.id, {}, { deleted: true });
        await numberStays(db, (await liveStays(db, tripId)).filter((s) => s.id !== stay.id));
      }
    }
    // Only deleting the last day shortens a dated trip; a middle day leaves the end date.
    if (wasLast) await syncEndDate(db, tripId);
  });
}

export interface NewCity {
  place: PlaceResult;
  nights: number;
}

/** Nights per city after the day cap: every city keeps at least one night, the later ones give way first. */
export function capNights(cities: NewCity[]): NewCity[] {
  const kept = cities.slice(0, MAX_GENERATED_DAYS);
  let used = 0;
  return kept.map((c, i) => {
    const room = MAX_GENERATED_DAYS - used - (kept.length - 1 - i);
    const nights = Math.max(1, Math.min(Math.floor(c.nights), room));
    used += nights;
    return { place: c.place, nights };
  });
}

/**
 * Creates a multi-place city or backpacking trip (`body.travel_style`, city trip by default): destination = first city, one stay per city in order (explicit
 * positions) with its nights, and one day per night in total (explicit positions, each owned by
 * its stay). With a start date the end date is start + days - 1. Queued as trip, stays, days; the
 * engine pushes stays before the days that reference them.
 */
export async function writeCreateTripWithStays(
  db: RumboDb,
  body: TripCreate,
  cities: NewCity[],
  origin: PlaceResult | null = null,
): Promise<void> {
  if (cities.length === 0) throw new RangeError("A multi-city trip needs at least one city.");
  const plan = capNights(cities);
  const total = plan.reduce((sum, c) => sum + c.nights, 0);
  const end =
    body.start_date === null || body.start_date === undefined
      ? (body.end_date ?? null)
      : new Date(Date.parse(`${body.start_date}T00:00:00Z`) + (total - 1) * 86_400_000).toISOString().slice(0, 10);
  await db.transaction("rw", [...db.tables], async () => {
    for (const c of plan) await cachePlace(db, c.place);
    if (origin) await cachePlace(db, origin);
    // Backpacking trips keep their first place as Day 1's first stop; city trips do not (the city is the destination).
    const backpacking = body.travel_style === "backpacking";
    await writeCreateTrip(db, {
      ...body,
      travel_style: backpacking ? "backpacking" : "city_trip",
      end_date: end,
      destination_place_id: plan[0].place.id,
      ...(origin ? { origin_place_id: origin.id } : {}),
    });
    let day = 0;
    for (const [position, c] of plan.entries()) {
      const stayId = crypto.randomUUID();
      await enqueueChange(db, "stays", stayId, {
        trip_id: body.id,
        place_id: c.place.id,
        position,
        nights: c.nights,
        notes: null,
      });
      for (let n = 0; n < c.nights; n++) {
        const dayId = await addDay(db, body.id, stayId, day++);
        if (backpacking && position === 0 && n === 0) await addStop(db, dayId, c.place, "other");
      }
    }
  });
}

/** Tombstones a day. Stops the server never saw must not be pushed into a day that is gone. */
async function removeDay(db: RumboDb, dayId: string): Promise<void> {
  const day = await db.days.get(dayId);
  if (!day) return;
  const stops = await liveStops(db, dayId);
  await hideNotesOfTargets(db, { dayIds: [dayId], stopIds: stops.map((s) => s.id) });
  // No hold for the dropped stop entries: nothing waits behind them, and the server tombstones those stops with the day.
  // The server tombstones the stops of a deleted day, so a queued update or delete of a synced stop
  // would only 404 after the day tombstone and end up quarantined: drop it. Never-synced creates are forgotten.
  for (const stop of await db.stops.where("day_id").equals(dayId).toArray()) {
    const queuedStop = await db.outbox.get(outboxKey("stops", stop.id));
    if (!queuedStop) continue;
    if (queuedStop.base_version === null) await enqueueChange(db, "stops", stop.id, {}, { deleted: true });
    else await db.outbox.delete(outboxKey("stops", stop.id));
  }
  // Journal entries and absences of the day: the server tombstones them with the day, so queued changes of
  // synced rows would be rejected after the day tombstone: drop them. Never-synced creates are forgotten.
  const absences = (await db.day_absences.where("trip_id").equals(day.trip_id as string).toArray()).filter((r) => r.day_id === dayId);
  const entries = await db.journal_entries.where("day_id").equals(dayId).toArray();
  for (const [table, rows] of [["day_absences", absences], ["journal_entries", entries]] as const) {
    for (const row of rows) {
      const queued = await db.outbox.get(outboxKey(table, row.id));
      if (!queued) continue;
      if (queued.base_version === null) await enqueueChange(db, table, row.id, {}, { deleted: true });
      else await db.outbox.delete(outboxKey(table, row.id));
    }
  }
  await enqueueChange(db, "days", dayId, {}, { deleted: true });
  // A deleted day no longer waits for its stay's move (`numberDays`): deletes go first.
  const queuedDay = await db.outbox.get(outboxKey("days", dayId));
  if (queuedDay?.after) await db.outbox.update(queuedDay.key, { after: undefined });
  // A lodging that loses its last day goes too (the server detaches days; it does not delete empty lodgings).
  const lodgingId = day.lodging_id as string | null | undefined;
  const lodging = lodgingId ? await db.lodgings.get(lodgingId) : undefined;
  if (lodging && live(lodging)) {
    const others = (await db.days.where("trip_id").equals(day.trip_id as string).toArray()).filter(
      (d) => live(d) && d.id !== dayId && d.lodging_id === lodging.id,
    );
    if (others.length === 0) await enqueueChange(db, "lodgings", lodging.id, {}, { deleted: true });
  }
}

// ---- day absences ------------------------------------------------------------------------
//
// A member who skips a day has one live absence row for (day, user). Rows are immutable on the
// server: skipping creates a row (new id), joining again tombstones it.

export interface DayAbsence {
  id: string;
  day_id: string;
  user_id: string;
}

/** The trip's live absences on live days. */
export async function readAbsences(db: RumboDb, tripId: string): Promise<DayAbsence[]> {
  const liveDayIds = new Set((await liveDays(db, tripId)).map((d) => d.id));
  return (await db.day_absences.where("trip_id").equals(tripId).toArray())
    .filter((r) => live(r) && liveDayIds.has(r.day_id as string))
    .map((r) => ({ id: r.id, day_id: r.day_id as string, user_id: r.user_id as string }));
}

/** Marks `userId` as skipping (`absent`) or joining a day. Editors and owners only (as the server). */
export async function writeSetAbsent(db: RumboDb, dayId: string, userId: string, absent: boolean): Promise<void> {
  const tripId = await tripOfDay(db, dayId);
  await requireRole(db, tripId);
  if (tripId === undefined) return;
  const current = (await readAbsences(db, tripId)).filter((a) => a.day_id === dayId && a.user_id === userId);
  if (absent) {
    if (current.length > 0) return;
    await enqueueChange(db, "day_absences", crypto.randomUUID(), { trip_id: tripId, day_id: dayId, user_id: userId });
  } else {
    for (const a of current) await enqueueChange(db, "day_absences", a.id, {}, { deleted: true });
  }
}

// ---- stays -------------------------------------------------------------------------------
//
// The server stores a stay row only; the days (new, removed, shifted) and the trip end date are
// the client's own changes, queued here. The engine pushes stays before days, deletes first and
// positions ascending (see sync.ts), so the server ends with the same order as the local store.

const byPosition = (a: SyncedRow, b: SyncedRow) => (a.position as number) - (b.position as number);

async function liveStays(db: RumboDb, tripId: string): Promise<SyncedRow[]> {
  return (await db.stays.where("trip_id").equals(tripId).toArray()).filter(live).sort(byPosition);
}

async function orderedDays(db: RumboDb, tripId: string): Promise<SyncedRow[]> {
  return (await liveDays(db, tripId)).sort(byPosition);
}

async function tripOfStay(db: RumboDb, stayId: string): Promise<string | undefined> {
  return (await db.stays.get(stayId))?.trip_id as string | undefined;
}

/** Where a stay's days go among `days` (which exclude them): before the first day of the next stay that has days, else the end. */
function blockIndex(following: SyncedRow[], days: SyncedRow[]): number {
  for (const stay of following) {
    const i = days.findIndex((d) => d.stay_id === stay.id);
    if (i >= 0) return i;
  }
  return days.length;
}

/** Makes the queued entry of a synced row wait for `after`. A create is never held: rows queued after it need it. */
async function holdBehind(db: RumboDb, table: "days" | "stays", id: string, after: string[]): Promise<void> {
  const entry = await db.outbox.get(outboxKey(table, id));
  if (!entry || entry.base_version === null || entry.deleted || entry.moveDays) return;
  await db.outbox.update(entry.key, { after: [...new Set([...(entry.after ?? []), ...after])] });
}

/** Queues the position of every day whose slot in `order` differs from its stored one. */
async function numberDays(db: RumboDb, order: SyncedRow[], after?: string[]): Promise<void> {
  for (const [i, d] of order.entries()) {
    if (d.position === i) continue;
    await enqueueChange(db, "days", d.id, { position: i });
    // The day moves only together with its stay: a refused stay change holds these (`holdAfterDependents`).
    if (after?.length) await holdBehind(db, "days", d.id, after);
  }
}

/**
 * After a delete closed a gap: the rows move up locally and the server closes the gap itself, so only a row that
 * already has a queued position (a move or create not pushed yet) gets its new slot queued, or the push would
 * place it by the outdated one.
 */
async function closeGap(db: RumboDb, table: "days" | "stops", rest: SyncedRow[]): Promise<void> {
  for (const [i, row] of rest.entries()) {
    if (row.position === i) continue;
    const queued = await db.outbox.get(outboxKey(table, row.id));
    if (queued && !queued.deleted && "position" in queued.data) await enqueueChange(db, table, row.id, { position: i });
    else await db.table(table).update(row.id, { position: i });
  }
}

/** Queues the final position of every stay whose slot in `order` differs (like days), so the push ends in the local order. `except` is written by the caller. */
async function numberStays(db: RumboDb, order: SyncedRow[], except?: string): Promise<void> {
  for (const [i, s] of order.entries()) {
    if (s.id !== except && s.position !== i) await enqueueChange(db, "stays", s.id, { position: i });
  }
}

/** Trip with a start date: end date = start + live day count - 1 (queued when it changes). */
async function syncEndDate(db: RumboDb, tripId: string): Promise<void> {
  const trip = await db.trips.get(tripId);
  const start = (trip?.start_date as string | null | undefined) ?? null;
  if (!trip || !live(trip) || !start) return;
  const count = Math.max((await liveDays(db, tripId)).length, 1);
  const end = new Date(Date.parse(`${start}T00:00:00Z`) + (count - 1) * 86_400_000).toISOString().slice(0, 10);
  if (trip.end_date !== end) await enqueueChange(db, "trips", tripId, { end_date: end });
}

/**
 * Inserts `count` new days at `index` among the trip's live days (all in `stayId` when given) and shifts the
 * later days by `count`; returns the new ids in order. Shared by the nights stepper and the split-drive writer.
 */
async function insertDaysAt(db: RumboDb, tripId: string, index: number, count: number, stayId?: string): Promise<string[]> {
  const days = await orderedDays(db, tripId);
  const ids: string[] = [];
  for (let k = 0; k < count; k++) ids.push(await addDay(db, tripId, stayId, index + k));
  for (const [i, d] of days.entries()) {
    const target = i < index ? i : i + count;
    if (d.position !== target) await enqueueChange(db, "days", d.id, { position: target });
  }
  return ids;
}

/** Inserts `count` new days right after day `afterDayId` (in `stayId` when given); later days shift. Returns the new ids in order. */
export async function insertDaysAfter(db: RumboDb, tripId: string, afterDayId: string, count: number, stayId?: string): Promise<string[]> {
  const index = (await orderedDays(db, tripId)).findIndex((d) => d.id === afterDayId);
  if (index < 0) throw new RangeError("The day to insert after is not a day of the trip.");
  return insertDaysAt(db, tripId, index + 1, count, stayId);
}

/** Adds `count` new days to a stay (after its last day, else before the next stay that has days) and shifts the later days. */
async function insertStayDays(db: RumboDb, tripId: string, stay: SyncedRow, count: number): Promise<void> {
  const days = await orderedDays(db, tripId);
  const own = days.filter((d) => d.stay_id === stay.id);
  const following = (await liveStays(db, tripId)).filter((s) => (s.position as number) > (stay.position as number));
  const index = own.length > 0 ? days.indexOf(own[own.length - 1]) + 1 : blockIndex(following, days);
  await insertDaysAt(db, tripId, index, count, stay.id);
}

/** Ids of the trip's days that carry transport (flight, train, bus, ferry) in the local store: travel days are not filled by a new stay. */
async function transportDayIds(db: RumboDb, tripId: string, days: SyncedRow[]): Promise<Set<string>> {
  const trip = await db.trips.get(tripId);
  const start = (trip?.start_date as string | null | undefined) ?? null;
  if (!start) return new Set();
  const bookings = await readBookings(db, tripId);
  if (bookings.length === 0) return new Set();
  const places = new Map<string, TransportPlace>(
    (await db.places.toArray()).map((p) => [p.id, { name: String(p.name ?? ""), timezone: (p.timezone as string | null | undefined) ?? null }] as const),
  );
  return new Set(days.filter((d) => transportForDay(bookings, places, { start_date: start }, { position: d.position as number }).length > 0).map((d) => d.id));
}

/**
 * Creates a stay with `nights` nights; returns its id. The place is cached like a destination. By default
 * (`fillStayless`) a dated trip's earliest run of days without a stay is taken first (`planStayFill`, the
 * backend rule) and only the nights beyond it add days; then `position` is ignored. Otherwise the stay goes
 * at `position` (default: last) with all-new days.
 */
export async function writeCreateStay(
  db: RumboDb,
  tripId: string,
  place: PlaceResult,
  nights: number,
  position?: number,
  fillStayless = true,
): Promise<string> {
  await requireRole(db, tripId);
  if (!isValidStayNights(nights)) throw new RangeError(`A stay needs 1 to ${MAX_STAY_NIGHTS} nights.`);
  const id = crypto.randomUUID();
  await db.transaction("rw", [...db.tables], async () => {
    await cachePlace(db, place);
    const stays = await liveStays(db, tripId);
    const days = await orderedDays(db, tripId);
    const trip = await db.trips.get(tripId);
    const plan = fillStayless
      ? planStayFill({
          days: days.map((d) => ({ id: d.id, stay_id: (d.stay_id as string | null | undefined) ?? null })),
          stays: stays.map((s) => s.id),
          nights,
          dated: !!trip?.start_date,
          travel: await transportDayIds(db, tripId, days),
        })
      : { fill: [], position: null };
    const at = Math.max(0, Math.min(plan.position ?? position ?? stays.length, stays.length));
    const placeholder: SyncedRow = { id, version: 0, position: -1 };
    await numberStays(db, [...stays.slice(0, at), placeholder, ...stays.slice(at)], id);
    await enqueueChange(db, "stays", id, { trip_id: tripId, place_id: place.id, position: at, nights, notes: null });
    // Taken days keep their position and stops; the stay is pushed before them (stays go before days).
    for (const dayId of plan.fill) await enqueueChange(db, "days", dayId, { stay_id: id });
    await insertStayDays(db, tripId, (await db.stays.get(id))!, nights - plan.fill.length);
    await syncEndDate(db, tripId);
  });
  return id;
}

/**
 * Sets a stay's nights: adds days after its last day, or removes its last days (and their stops). With
 * `keepDays` those last days stay where they are and are only detached, as in `writeDeleteStay`. A lodging
 * they share with a remaining day ends there: days added later go in between, and its days must stay consecutive.
 */
export async function writeSetStayNights(db: RumboDb, stayId: string, nights: number, keepDays = false): Promise<void> {
  await requireRole(db, await tripOfStay(db, stayId));
  const stay = await db.stays.get(stayId);
  if (!stay || !live(stay)) return;
  if (!isValidStayNights(nights)) throw new RangeError(`A stay needs 1 to ${MAX_STAY_NIGHTS} nights.`);
  await db.transaction("rw", [...db.tables], async () => {
    await setStayNightsIn(db, stayId, nights, keepDays);
  });
}

/** The unguarded write of `writeSetStayNights`: runs inside a transaction whose role check was done before it opened. */
async function setStayNightsIn(db: RumboDb, stayId: string, nights: number, keepDays: boolean): Promise<void> {
  const stay = await db.stays.get(stayId);
  if (!stay || !live(stay)) return;
  const tripId = stay.trip_id as string;
  {
    const days = await orderedDays(db, tripId);
    const own = days.filter((d) => d.stay_id === stayId);
    const diff = nights - own.length;
    await enqueueChange(db, "stays", stayId, { nights });
    if (diff > 0) {
      await insertStayDays(db, tripId, stay, diff);
    } else if (diff < 0 && keepDays) {
      for (const d of own.slice(diff)) await enqueueChange(db, "days", d.id, { stay_id: null });
      const staying = own.slice(0, diff);
      const shared = new Set(staying.map((d) => d.lodging_id).filter(Boolean));
      for (const d of days.slice(days.indexOf(staying[staying.length - 1]) + 1)) {
        if (!shared.has(d.lodging_id)) continue;
        await enqueueChange(db, "days", d.id, { lodging_id: null });
        // The server applies day changes one by one and refuses a split lodging: see `releasesLodging`.
        await db.outbox.update(outboxKey("days", d.id), { releasesLodging: d.position as number });
      }
    } else if (diff < 0) {
      const gone = new Set(own.slice(diff).map((d) => d.id));
      for (const id of gone) await removeDay(db, id);
      await numberDays(db, days.filter((d) => !gone.has(d.id)));
    }
    await syncEndDate(db, tripId);
  }
}

/**
 * Steps a stay's nights by `delta` (clamped to 1..MAX_STAY_NIGHTS) against the stored stay inside the
 * transaction, so taps made before the list re-renders each count (like the packing list's quantity step).
 * `keepDays` is as in `writeSetStayNights`.
 */
export async function writeStepStayNights(db: RumboDb, stayId: string, delta: number, keepDays = false): Promise<void> {
  await requireRole(db, await tripOfStay(db, stayId));
  await db.transaction("rw", [...db.tables], async () => {
    const stay = await db.stays.get(stayId);
    if (!stay || !live(stay)) return;
    const current = stay.nights as number;
    const next = Math.max(1, Math.min(MAX_STAY_NIGHTS, current + delta));
    if (next !== current) await setStayNightsIn(db, stayId, next, keepDays);
  });
}

/** Moves a stay to `position` together with its block of days; positions stay contiguous. */
export async function writeMoveStay(db: RumboDb, stayId: string, position: number): Promise<void> {
  await requireRole(db, await tripOfStay(db, stayId));
  const stay = await db.stays.get(stayId);
  if (!stay || !live(stay)) return;
  const tripId = stay.trip_id as string;
  await db.transaction("rw", [...db.tables], async () => {
    const order = (await liveStays(db, tripId)).filter((s) => s.id !== stayId);
    const at = Math.max(0, Math.min(position, order.length));
    order.splice(at, 0, stay);
    const days = await orderedDays(db, tripId);
    const block = days.filter((d) => d.stay_id === stayId);
    const rest = days.filter((d) => d.stay_id !== stayId);
    const index = blockIndex(order.slice(at + 1), rest);
    const key = outboxKey("stays", stayId);
    await enqueueChange(db, "stays", stayId, { position: at });
    // Only this entry moves days; it no longer waits for an earlier move of another stay.
    await db.outbox.update(key, { moveDays: true, after: undefined });
    await numberStays(db, order, stayId);
    // The siblings' numbers follow from this move, so they wait for it like the days do.
    for (const [i, s] of order.entries()) if (i !== at && s.position !== i) await holdBehind(db, "stays", s.id, [key]);
    await numberDays(db, [...rest.slice(0, index), ...block, ...rest.slice(index)], [key]);
  });
}

/** Deletes a stay (tombstone). Its days are detached, or deleted with their stops when `deleteDays`. */
export async function writeDeleteStay(db: RumboDb, stayId: string, deleteDays = false): Promise<void> {
  await requireRole(db, await tripOfStay(db, stayId));
  const stay = await db.stays.get(stayId);
  if (!stay) return;
  const tripId = stay.trip_id as string;
  await db.transaction("rw", [...db.tables], async () => {
    const days = await orderedDays(db, tripId);
    const own = days.filter((d) => d.stay_id === stayId);
    await enqueueChange(db, "stays", stayId, {}, { deleted: true });
    for (const d of own) {
      if (deleteDays) await removeDay(db, d.id);
      else await enqueueChange(db, "days", d.id, { stay_id: null });
    }
    await numberStays(db, (await liveStays(db, tripId)).filter((s) => s.id !== stayId));
    if (deleteDays) {
      const gone = new Set(own.map((d) => d.id));
      await numberDays(db, days.filter((d) => !gone.has(d.id)));
      await syncEndDate(db, tripId);
    }
  });
}

/**
 * After 'Keep theirs' on a stay conflict: the server stores the stay row only, so the client's own day
 * creates, deletes and moves for it no longer apply. Drops the queued day writes of the stay (unsynced
 * creates are forgotten, synced days get their stored row back; entries queued behind a dropped write via `after`,
 * e.g. a split-drive Undo's lodging delete, are held like sync.ts does), then re-derives the rest from the server's
 * stay: a deleted stay leaves no day pointing at it, a live stay keeps the server's nights (never queued smaller, the
 * pull brings the matching days), and day positions and the trip end date follow. Runs inside the caller's transaction.
 */
export async function reconcileStayAfterTheirs(db: RumboDb, stayId: string): Promise<void> {
  const stay = await db.stays.get(stayId);
  if (!stay) return;
  const tripId = stay.trip_id as string;
  const mine = (row: SyncedRow | null | undefined) => row?.stay_id === stayId;
  const dropped: string[] = [];
  for (const entry of await db.outbox.where("table").equals("days").toArray()) {
    const day = await db.days.get(entry.id);
    if (day?.trip_id !== tripId || !(mine(day) || mine(entry.before))) continue;
    if (entry.base_version === null) {
      await removeDay(db, entry.id);
      dropped.push(entry.key);
    } else if (entry.deleted) {
      if (entry.before) await db.days.put(entry.before);
      await db.outbox.delete(entry.key);
      dropped.push(entry.key);
    } else if ("stay_id" in entry.data) {
      // Only the stay link is structural; other queued edits of the day (lodging, title, notes) stay.
      const { stay_id: _stay, ...rest } = entry.data;
      await db.days.update(entry.id, { stay_id: entry.before?.stay_id ?? null });
      if (Object.keys(rest).length > 0) await db.outbox.put({ ...entry, data: rest, rev: entry.rev + 1 });
      else {
        await db.outbox.delete(entry.key);
        dropped.push(entry.key);
      }
    }
  }
  // After the loop: the loop works on entries read before it, so holding inside it could be undone by a later
  // put of a stale copy of a dependent (which would drop its `quarantined`).
  const held = new Map<string, string[] | undefined>();
  for (const key of dropped) {
    for (const k of await holdAfterDependents(db, key)) held.set(k, (await db.outbox.get(k))?.after);
  }
  const days = await orderedDays(db, tripId);
  const own = days.filter((d) => d.stay_id === stayId);
  if (!live(stay)) {
    // The server detached the days and the pull brings their new version; show them detached meanwhile.
    for (const d of own) await db.days.update(d.id, { stay_id: null });
  }
  // A live stay keeps the server's nights: when they exceed the local day count the other user's days are
  // not pulled yet, and queuing nights = own.length would shrink the stay on the server.
  await numberDays(db, days);
  await syncEndDate(db, tripId);
  // These writes go through enqueueChange, which releases a held field update and prunes its `after`: put the hold back
  // (the renumbered data stays). Only the user's own later edit may release it.
  for (const [key, after] of held) {
    const e = await db.outbox.get(key);
    if (e) await db.outbox.put({ ...e, quarantined: true, heldByRefusal: true, after });
  }
}

// ---- lodgings ----------------------------------------------------------------------------
//
// A lodging is a row of its own; which days sleep there is each day's `lodging_id` (the days are
// separate day changes, as the server expects). The engine pushes a lodging before the days that
// point at it, and a lodging delete after the days. A lodging linked to a booking the server has
// not seen yet is pushed without the link, which follows as an update (see sync.ts).

async function tripOfLodging(db: RumboDb, lodgingId: string): Promise<string | undefined> {
  return (await db.lodgings.get(lodgingId))?.trip_id as string | undefined;
}

async function liveLodgingDays(db: RumboDb, lodgingId: string, tripId: string): Promise<SyncedRow[]> {
  return (await db.days.where("trip_id").equals(tripId).toArray()).filter((d) => live(d) && d.lodging_id === lodgingId);
}

/** Days of the trip, validated: every id must be a live day of this trip. */
async function tripDays(db: RumboDb, tripId: string, dayIds: string[]): Promise<SyncedRow[]> {
  const ids = [...new Set(dayIds)];
  const rows = (await db.days.bulkGet(ids)).filter((d): d is SyncedRow => d !== undefined && live(d) && d.trip_id === tripId);
  if (rows.length !== ids.length) throw new RangeError("A lodging's days must be days of the trip.");
  return rows;
}

/**
 * Splits a lodging around nights that leave it: its remaining days (`leaving` excluded) that no longer touch the first
 * remaining run get a fresh lodging row per run, with the same place and notes and no booking link (the first run keeps
 * the row and the link, as `lodgings_service.split_lodging_at_gap` does on the server). The fresh rows are queued here;
 * the day moves are returned, not queued, so the caller can send them in an order the server accepts (see `moveDaysInOrder`).
 * Reused wherever a day leaves the middle of a multi-night lodging.
 */
export async function splitLodgingAround(
  db: RumboDb,
  tripId: string,
  lodgingId: string,
  leaving: ReadonlySet<string>,
): Promise<{ day: SyncedRow; lodgingId: string }[]> {
  const old = await db.lodgings.get(lodgingId)
  if (!old || !live(old)) return []
  const ordered = await orderedDays(db, tripId)
  const runs: SyncedRow[][] = []
  let previous = -2
  ordered.forEach((d, i) => {
    if (d.lodging_id !== lodgingId || leaving.has(d.id)) return
    if (i === previous + 1 && runs.length > 0) runs[runs.length - 1].push(d)
    else runs.push([d])
    previous = i
  })
  const moves: { day: SyncedRow; lodgingId: string }[] = []
  for (const run of runs.slice(1)) {
    const id = crypto.randomUUID()
    await enqueueChange(db, "lodgings", id, {
      trip_id: tripId,
      place_id: old.place_id,
      booking_id: null,
      notes: (old.notes as string | null | undefined) ?? null,
    })
    for (const d of run) moves.push({ day: d, lodgingId: id })
  }
  return moves
}

/**
 * Queues day lodging changes (`lodgingId` null = the day sleeps nowhere) in an order the server accepts. It applies day
 * changes one by one and refuses a step that breaks a lodging's consecutive days, so the order is simulated: from the
 * current day-to-lodging map, repeatedly take a move that leaves every lodging it touches consecutive (one that was
 * already broken does not count). If none is left the rest goes farthest day first. Each entry is marked
 * `releasesLodging` with a descending key in that order, which sync.ts sorts on ahead of queue order (an earlier
 * queued edit of the day keeps its old queue number).
 */
async function moveDaysInOrder(
  db: RumboDb,
  tripId: string,
  moves: { day: SyncedRow; lodgingId: string | null }[],
): Promise<void> {
  const ordered = await orderedDays(db, tripId);
  const index = new Map(ordered.map((d, i) => [d.id, i]));
  const current = new Map<string, string | null>(ordered.map((d) => [d.id, (d.lodging_id as string | null | undefined) ?? null]));
  const consecutive = (lodging: string | null | undefined) => {
    if (!lodging) return true;
    const at = ordered.filter((d) => current.get(d.id) === lodging).map((d) => index.get(d.id)!);
    return at.every((i, k) => k === 0 || i === at[k - 1] + 1);
  };
  const pending = [...moves].sort((a, b) => (b.day.position as number) - (a.day.position as number));
  const sequence: typeof pending = [];
  while (pending.length > 0) {
    let pick = pending.findIndex((m) => {
      const from = current.get(m.day.id);
      const wasFine = consecutive(from) && consecutive(m.lodgingId);
      current.set(m.day.id, m.lodgingId);
      const ok = !wasFine || (consecutive(from) && consecutive(m.lodgingId));
      current.set(m.day.id, from ?? null);
      return ok;
    });
    if (pick < 0) pick = 0;
    const [m] = pending.splice(pick, 1);
    current.set(m.day.id, m.lodgingId);
    sequence.push(m);
  }
  for (const [i, m] of sequence.entries()) {
    await enqueueChange(db, "days", m.day.id, { lodging_id: m.lodgingId });
    await db.outbox.update(outboxKey("days", m.day.id), { releasesLodging: sequence.length - i });
  }
}

/** Hands `dayIds` over to a lodging; a lodging that loses its last day to this is deleted, one that loses a middle day is split. */
async function assignDays(
  db: RumboDb,
  tripId: string,
  lodgingId: string,
  days: SyncedRow[],
  releasing: SyncedRow[] = [],
): Promise<void> {
  const oldOwners = new Set<string>();
  const taking = days.filter((d) => d.lodging_id !== lodgingId)
  const moves: { day: SyncedRow; lodgingId: string | null }[] = [
    ...releasing.map((day) => ({ day, lodgingId: null })),
    ...taking.map((day) => ({ day, lodgingId })),
  ]
  const leaving = new Set(taking.map((d) => d.id))
  for (const d of taking) if (typeof d.lodging_id === "string") oldOwners.add(d.lodging_id)
  for (const owner of oldOwners) moves.push(...(await splitLodgingAround(db, tripId, owner, leaving)))
  await moveDaysInOrder(db, tripId, moves)
  for (const owner of oldOwners) {
    const old = await db.lodgings.get(owner);
    if (old && live(old) && (await liveLodgingDays(db, owner, tripId)).length === 0) {
      await enqueueChange(db, "lodgings", owner, {}, { deleted: true });
    }
  }
}

/** Creates a lodging at `place` for `dayIds` (days sleeping elsewhere switch over); returns its id. The place is cached like a stop's. */
export async function writeAddLodging(
  db: RumboDb,
  tripId: string,
  place: PlaceResult,
  dayIds: string[],
  options: { notes?: string | null; bookingId?: string | null } = {},
): Promise<string> {
  await requireRole(db, tripId);
  const id = crypto.randomUUID();
  await db.transaction("rw", [...db.tables], async () => {
    const days = await tripDays(db, tripId, dayIds);
    await cachePlace(db, place);
    await enqueueChange(db, "lodgings", id, {
      trip_id: tripId,
      place_id: place.id,
      booking_id: options.bookingId ?? null,
      notes: options.notes ?? null,
    });
    await assignDays(db, tripId, id, days);
  });
  return id;
}

export interface LodgingEdit {
  place?: PlaceResult;
  notes?: string | null;
  bookingId?: string | null;
  /** The days that sleep here afterwards: others are released (lodging_id null), new ones taken over. */
  dayIds?: string[];
}

/** Changes a lodging's place, notes, booking and days. */
export async function writeUpdateLodging(db: RumboDb, lodgingId: string, edit: LodgingEdit): Promise<void> {
  await requireRole(db, await tripOfLodging(db, lodgingId));
  const lodging = await db.lodgings.get(lodgingId);
  if (!lodging || !live(lodging)) return;
  const tripId = lodging.trip_id as string;
  await db.transaction("rw", [...db.tables], async () => {
    const patch: Record<string, unknown> = {};
    if (edit.place) {
      await cachePlace(db, edit.place);
      patch.place_id = edit.place.id;
    }
    if (edit.notes !== undefined) patch.notes = edit.notes;
    if (edit.bookingId !== undefined) patch.booking_id = edit.bookingId;
    const wanted = edit.dayIds ? await tripDays(db, tripId, edit.dayIds) : undefined;
    if (wanted && wanted.length === 0) throw new RangeError("A lodging needs at least one day.");
    if (Object.keys(patch).length > 0) await enqueueChange(db, "lodgings", lodgingId, patch);
    if (wanted) {
      const keep = new Set(wanted.map((d) => d.id));
      const releasing = (await liveLodgingDays(db, lodgingId, tripId)).filter((d) => !keep.has(d.id));
      await assignDays(db, tripId, lodgingId, wanted, releasing);
    }
  });
}

/** Deletes a lodging (tombstone); its days stay and sleep nowhere (lodging_id null). */
export async function writeDeleteLodging(db: RumboDb, lodgingId: string): Promise<void> {
  await requireRole(db, await tripOfLodging(db, lodgingId));
  const lodging = await db.lodgings.get(lodgingId);
  if (!lodging || !live(lodging)) return;
  await db.transaction("rw", [...db.tables], async () => {
    for (const d of await liveLodgingDays(db, lodgingId, lodging.trip_id as string)) {
      await enqueueChange(db, "days", d.id, { lodging_id: null });
    }
    await enqueueChange(db, "lodgings", lodgingId, {}, { deleted: true });
  });
}

/** Puts a day's stops in `orderedIds` order through the same position writes as manual moves. */
export async function writeReorderStops(db: RumboDb, orderedIds: string[]): Promise<void> {
  for (const [i, id] of orderedIds.entries()) {
    if ((await db.stops.get(id))?.position !== i) await writePatchStop(db, id, { position: i });
  }
}
