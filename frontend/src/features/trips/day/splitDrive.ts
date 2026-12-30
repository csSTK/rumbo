import type { RumboDb, SyncedRow } from "../../../shared/offline/db";
import { enqueueChange, outboxKey } from "../../../shared/offline/outbox";
import { guardedTransaction, insertDaysAfter, isValidStayNights } from "../local";
import type { PlaceResult } from "../api";
import type { OvernightSuggestions } from "./splitDriveTypes";

/**
 * Local-first "Split this drive": the split day keeps its id and becomes part 1, N new days follow it, and each
 * part 1..N ends with a sleep stop and a lodging at the picked place. Everything goes through the outbox, so it
 * works offline; the server recomputes the legs after sync. The undo plan is kept in Dexie meta.
 */

const live = (row: SyncedRow | undefined): row is SyncedRow => !!row && !row.deleted_at;
const DAY_MS = 86_400_000;

/** The trip's live days in position order. */
export const liveDaysInOrder = (rows: SyncedRow[]): SyncedRow[] => rows.filter(live).sort((a, b) => (a.position as number) - (b.position as number));

/** True when the day's lodging also covers the day before, so the drive cannot be split there. */
export function lodgingSpansPreviousDay(days: SyncedRow[], dayId: string): boolean {
  const ordered = liveDaysInOrder(days);
  const index = ordered.findIndex((d) => d.id === dayId);
  const lodgingId = index > 0 ? ((ordered[index].lodging_id as string | null | undefined) ?? null) : null;
  return !!lodgingId && ordered[index - 1].lodging_id === lodgingId;
}

export const splitUndoKey = (dayId: string) => `splitDriveUndo:${dayId}`;

export type SplitRefusal =
  /** The day's lodging also covers the day before it: moving it to the last part would break the consecutive nights. */
  | "lodging_spans_previous_day"
  /** A night has no candidate to pick (or the pick is out of range). */
  | "no_candidate"
  /** The day is gone, or the stay would exceed its night limit. */
  | "day_missing"
  | "too_many_nights";

export type SplitResult = { status: "applied"; newDayIds: string[] } | { status: "refused"; reason: SplitRefusal };

/** The parts of the drive for display: night k ends part k, the last part has no night. */
export interface SplitPart {
  /** 1-based part number. */
  part: number;
  /** Approx. drive minutes of the part. */
  minutes: number;
  stopIds: string[];
}

export function splitParts(s: OvernightSuggestions): SplitPart[] {
  return [
    ...s.nights.map((n, i) => ({ part: i + 1, minutes: n.drive_minutes, stopIds: n.stop_ids })),
    { part: s.nights.length + 1, minutes: s.last_part_minutes, stopIds: s.last_part_stop_ids },
  ];
}

/**
 * Part (0-based) of each stop, in the day's stop order. A stop listed by the response goes to its list's part.
 * A stop in no list (e.g. reached over a 0 s leg) arrived with the stop before it, so it joins that stop's
 * part (the first stop: part 1; the server puts such stops into the part of their arrival too). Parts never
 * decrease along the order, so each part is a contiguous run and the stop order is kept.
 */
export function assignParts(stopIds: string[], s: OvernightSuggestions): number[] {
  const listed = new Map<string, number>();
  splitParts(s).forEach((p, i) => p.stopIds.forEach((id) => listed.set(id, i)));
  let prev = 0;
  return stopIds.map((id) => {
    prev = Math.max(prev, listed.get(id) ?? prev);
    return prev;
  });
}

interface SplitUndo {
  tripId: string;
  dayId: string;
  createdDays: string[];
  createdStops: string[];
  createdLodgings: string[];
  /** Before-values (days: all of the trip, stops: the moved ones), restored column by column on Undo. */
  days: { id: string; position: number; lodging_id: string | null; overnight_stop_id: string | null }[];
  stops: { id: string; day_id: string; position: number }[];
  /** The old lodging row of the split day, as it was (its data ends on a fresh row on the last part). */
  lodging: { id: string; place_id: string; booking_id: string | null; notes: string | null } | null;
  trip: { end_date: string | null } | null;
  stay: { id: string; nights: number } | null;
  /** Stops that stayed on the split day (part 1, minus the new sleep stop). */
  retained: number;
  /**
   * Rows the apply wrote: the outbox revision it left (while unsynced) and the values the row had afterwards in the
   * columns written. Undo is offered while each row still matches (an edit queued here, or pulled from the server,
   * changes a revision or a value); the server's own answer to the apply (versions, timestamps) does not.
   */
  touched: { table: string; id: string; seq: number | null; rev: number; fields: Record<string, unknown> }[];
}

type OutboxRevs = Map<string, number>;
async function outboxRevs(db: RumboDb): Promise<OutboxRevs> {
  return new Map((await db.outbox.toArray()).map((e) => [e.key, e.rev]));
}

/**
 * Splits the day into N + 1 parts (N = suggestion.nights.length). `picks[k]` is the index of the chosen
 * candidate of night k + 1 (default 0). Returns a typed refusal without writing anything when the split cannot apply.
 */
export async function writeSplitDrive(
  db: RumboDb,
  tripId: string,
  dayId: string,
  suggestion: OvernightSuggestions,
  picks: number[] = [],
): Promise<SplitResult> {
  const places: PlaceResult[] = [];
  for (const [i, night] of suggestion.nights.entries()) {
    const candidate = night.candidates[picks[i] ?? 0];
    if (!candidate) return { status: "refused", reason: "no_candidate" };
    places.push(candidate.place);
  }
  const count = places.length;
  if (count === 0) return { status: "refused", reason: "no_candidate" };

  return guardedTransaction(db, tripId, "editor", async (tx): Promise<SplitResult> => {
    const days = liveDaysInOrder(await db.days.where("trip_id").equals(tripId).toArray());
    const index = days.findIndex((d) => d.id === dayId);
    if (index < 0) return { status: "refused", reason: "day_missing" };
    const split = days[index];
    const lodgingId = (split.lodging_id as string | null | undefined) ?? null;
    if (lodgingSpansPreviousDay(days, dayId)) return { status: "refused", reason: "lodging_spans_previous_day" };
    const stayId = (split.stay_id as string | null | undefined) ?? null;
    const stay = stayId ? await db.stays.get(stayId) : undefined;
    const liveStay = live(stay) ? stay : undefined;
    if (liveStay && !isValidStayNights((liveStay.nights as number) + count)) return { status: "refused", reason: "too_many_nights" };
    const trip = await db.trips.get(tripId);
    const stops = (await db.stops.where("day_id").equals(dayId).toArray()).filter(live).sort((a, b) => (a.position as number) - (b.position as number));

    // Before-values, then the outbox revisions to tell afterwards what the apply wrote.
    const undo: SplitUndo = {
      tripId,
      dayId,
      createdDays: [],
      createdStops: [],
      createdLodgings: [],
      days: days.map((d) => ({
        id: d.id,
        position: d.position as number,
        lodging_id: (d.lodging_id as string | null | undefined) ?? null,
        overnight_stop_id: (d.overnight_stop_id as string | null | undefined) ?? null,
      })),
      stops: [],
      retained: 0,
      lodging: null,
      trip: trip ? { end_date: (trip.end_date as string | null | undefined) ?? null } : null,
      stay: liveStay ? { id: liveStay.id, nights: liveStay.nights as number } : null,
      touched: [],
    };
    const revsBefore = await outboxRevs(db);

    const newDays = await insertDaysAfter(db, tripId, dayId, count, liveStay?.id);
    undo.createdDays = newDays;
    const partDays = [dayId, ...newDays];
    const last = partDays[count];

   
    // Stops of parts 2..N+1 move to their day, in order, keeping ids. They are queued last stop first, each at the
    // front of its target (push position 0): the server shifts the stops behind a moved one and bumps their versions,
    // so a stop queued later must not sit behind an earlier-moved one in its old day, and inserting at the front of the
    // group yields the final order. The local rows get their final positions.
    const parts = assignParts(stops.map((s) => s.id), suggestion);
    const partOf = (i: number) => Math.min(parts[i], count);
    const perPart: number[] = partDays.map(() => 0);
    for (let i = 0; i < stops.length; i++) perPart[partOf(i)]++;
    undo.retained = perPart[0];
    const seen: number[] = partDays.map(() => 0);
    const finalAt = stops.map((_, i) => seen[partOf(i)]++);
    for (let i = stops.length - 1; i >= 0; i--) {
      const p = partOf(i);
      if (p === 0) continue;
      undo.stops.unshift({ id: stops[i].id, day_id: dayId, position: stops[i].position as number });
      await enqueueChange(db, "stops", stops[i].id, { day_id: partDays[p], position: 0 });
      await db.stops.update(stops[i].id, { position: finalAt[i] });
    }
    // The day's overnight stop stays on the day that holds it (the last part in the usual case): a day's overnight stop
    // must be one of its own stops, so it cannot always sit on the last part (the epic's wording).
    const overnight = (split.overnight_stop_id as string | null | undefined) ?? null;
    const overnightPart = overnight ? stops.findIndex((s) => s.id === overnight) : -1;
    const overnightDay = overnightPart >= 0 ? partDays[partOf(overnightPart)] : null;
    if (overnight && overnightDay !== dayId) {
      await enqueueChange(db, "days", dayId, { overnight_stop_id: null });
      if (overnightDay) await enqueueChange(db, "days", overnightDay, { overnight_stop_id: overnight });
    }

    // A sleep stop and a lodging at the picked place close parts 1..N. The old lodging's data ends on the last part, but the
    // server forbids a lodging whose days are not consecutive at any step (and drops one that loses its last day), so the
    // old row is not moved day by day: it stays on the split day, now holding part 1's picked place, and a fresh row with the
    // old place, booking link and notes takes the last part and the old lodging's later days (Undo restores the old row).
    const old = lodgingId ? await db.lodgings.get(lodgingId) : undefined;
    const oldRow = live(old) ? old : undefined;
    if (oldRow) {
      undo.lodging = { id: oldRow.id, place_id: oldRow.place_id as string, booking_id: (oldRow.booking_id as string | null) ?? null, notes: (oldRow.notes as string | null) ?? null };
    }
    for (const [k, place] of places.entries()) {
      undo.createdStops.push(await tx.addStop(partDays[k], place, "sleep"));
      if (k === 0 && oldRow) {
        await enqueueChange(db, "lodgings", oldRow.id, { place_id: place.id, booking_id: null, notes: null });
        continue;
      }
      const id = crypto.randomUUID();
      await enqueueChange(db, "lodgings", id, { trip_id: tripId, place_id: place.id, booking_id: null, notes: null });
      undo.createdLodgings.push(id);
      await enqueueChange(db, "days", partDays[k], { lodging_id: id });
    }
    if (oldRow) {
      const id = crypto.randomUUID();
      await enqueueChange(db, "lodgings", id, { trip_id: tripId, place_id: undo.lodging!.place_id, booking_id: undo.lodging!.booking_id, notes: undo.lodging!.notes });
      undo.createdLodgings.push(id);
      await enqueueChange(db, "days", last, { lodging_id: id });
      // The old lodging's later days must leave it BEFORE a new day is inserted between them and the split day (the server
      // rejects a create that splits a lodging's days). Their entry therefore carries no position (it would sort after the
      // creates); the server shifts them itself when it inserts the new days, the local rows keep the shifted positions.
      for (const d of days) {
        if (d.id === dayId || d.lodging_id !== oldRow.id) continue;
        await enqueueChange(db, "days", d.id, { lodging_id: id });
        const entry = await db.outbox.get(outboxKey("days", d.id));
        if (entry) {
          const { position: _shifted, ...rest } = entry.data;
          await db.outbox.update(entry.key, { data: rest });
        }
      }
    }

    // The stay grows by the new nights and a dated trip ends N days later (undated: positions only).
    if (liveStay) await enqueueChange(db, "stays", liveStay.id, { nights: (liveStay.nights as number) + count });
    const end = (trip?.end_date as string | null | undefined) ?? null;
    if (trip && live(trip) && trip.start_date && end) {
      await enqueueChange(db, "trips", tripId, { end_date: new Date(Date.parse(`${end}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10) });
    }

    for (const e of await db.outbox.toArray()) {
      if (revsBefore.get(e.key) === e.rev) continue;
      const row = await db.table<SyncedRow, string>(e.table).get(e.id);
      const fields = Object.fromEntries(Object.keys(e.data).filter((k) => k !== "source").map((k) => [k, row?.[k] ?? null]));
      undo.touched.push({ table: e.table, id: e.id, seq: e.seq ?? null, rev: e.rev, fields });
    }
    await pruneSplitRecords(db).catch(() => undefined);
    await db.setMeta(splitUndoKey(dayId), undo);
    const hold: SplitHold = { appliedAt: Date.now(), syncedAt: null, dayIds: partDays, keys: undo.touched.map((t) => outboxKey(t.table as never, t.id)) };
    await db.setMeta(splitHoldKey(dayId), hold);
    return { status: "applied", newDayIds: newDays };
  });
}

export const splitHoldKey = (dayId: string) => `splitDriveHold:${dayId}`;

/** Marker that hides the Split offer after an apply, until feasibility data fetched after the apply synced arrives. */
interface SplitHold {
  appliedAt: number;
  /** When the apply's outbox entries were first seen gone (synced); null while still queued. */
  syncedAt: number | null;
  /** The split day and the days the split created; absent in holds stored by older versions. */
  dayIds?: string[];
  keys: string[];
}

/** `dayIds`: the days whose legs the hold waits for; null for a hold stored before they were recorded (it then waits for every leg). */
export type SplitHoldState = { drained: boolean; syncedAt: number | null; dayIds: string[] | null };

/** The hold of a day's last split, or null when there is none. `drained`: none of the apply's outbox entries is left. */
export async function readSplitHold(db: RumboDb, dayId: string): Promise<SplitHoldState | null> {
  const hold = await db.getMeta<SplitHold>(splitHoldKey(dayId));
  if (!hold) return null;
  const dayIds = hold.dayIds ?? null;
  if (hold.syncedAt !== null) return { drained: true, syncedAt: hold.syncedAt, dayIds };
  // A refused create that is only kept for its text will never sync: it does not hold the offer back.
  for (const e of await db.outbox.bulkGet(hold.keys)) if (e && !e.refused) return { drained: false, syncedAt: null, dayIds };
  return { drained: true, syncedAt: null, dayIds };
}

/** Records the moment the apply's entries were seen synced; feasibility data fetched after it may lift the hold. */
export async function markSplitSynced(db: RumboDb, dayId: string): Promise<void> {
  const hold = await db.getMeta<SplitHold>(splitHoldKey(dayId));
  if (hold && hold.syncedAt === null) await db.setMeta(splitHoldKey(dayId), { ...hold, syncedAt: Date.now() });
}

/**
 * Drops the hold and undo records of days that no longer exist locally (day delete, sync removal, a left or deleted
 * trip removed with its days), so they do not stay in Dexie meta for good. A record is only written while its day
 * exists here and an unsynced day has its local row, so a missing or soft-deleted day row means orphaned. Reads only the
 * few `splitDrive*` meta keys (indexed prefix range); run by each apply, so at most the last split's records are left over.
 */
export async function pruneSplitRecords(db: RumboDb): Promise<void> {
  const rows = await db.meta.where("key").startsWith("splitDrive").toArray();
  const dayIds = new Set<string>();
  for (const r of rows) {
    const m = /^splitDrive(?:Undo|Hold):(.+)$/.exec(r.key);
    if (m) dayIds.add(m[1]);
  }
  for (const dayId of dayIds) {
    const day = await db.days.get(dayId);
    if (!day || day.deleted_at) await db.meta.bulkDelete([splitUndoKey(dayId), splitHoldKey(dayId)]);
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Whether Undo is offered: the apply's plan is stored and every row it wrote still looks like the apply left it
 * (live, the written columns unchanged) with no other edit queued on it (the outbox entry is the apply's own, by seq and revision, or the
 * entry is gone because the apply synced). So the server's answers to the apply do not hide it; a later edit here or
 * one pulled from the server in a written column does.
 */
export async function readSplitUndoState(db: RumboDb, dayId: string): Promise<"available" | "hidden"> {
  const undo = await db.getMeta<SplitUndo>(splitUndoKey(dayId));
  if (!undo) return "hidden";
  for (const t of undo.touched) {
    const entry = await db.outbox.get(outboxKey(t.table as never, t.id));
    if (entry && (entry.rev !== t.rev || (entry.seq ?? null) !== t.seq)) return "hidden";
    const row = await db.table<SyncedRow, string>(t.table).get(t.id);
    if (!row || row.deleted_at) return "hidden";
    for (const [k, v] of Object.entries(t.fields)) if (!same(row[k], v)) return "hidden";
  }
  return (await hasForeignContent(db, undo)) ? "hidden" : "available";
}

/**
 * True when a created day or sleep stop carries something the split did not put there (Undo would delete it with the
 * row): a title or note on the day, another stop, a journal entry, an absence, or a private note (edits of the sleep stops' own columns are caught by the touched-column check).
 */
async function hasForeignContent(db: RumboDb, undo: SplitUndo): Promise<boolean> {
  const moved = new Set(undo.stops.map((s) => s.id));
  const sleeping = new Set(undo.createdStops);
  const days = new Set(undo.createdDays);
  for (const id of days) {
    const day = await db.days.get(id);
    if (day && (day.title || day.notes)) return true;
    for (const s of await db.stops.where("day_id").equals(id).toArray()) {
      if (!live(s) || moved.has(s.id) || sleeping.has(s.id)) continue;
      return true;
    }
    if ((await db.journal_entries.where("day_id").equals(id).toArray()).some(live)) return true;
    if ((await db.day_absences.where("trip_id").equals(undo.tripId).toArray()).some((a) => live(a) && a.day_id === id)) return true;
  }
  const targets = new Set([...days, ...sleeping, ...moved]);
  return (await db.private_notes.toArray()).some(
    (n) => live(n) && ((typeof n.day_id === "string" && days.has(n.day_id)) || (typeof n.stop_id === "string" && targets.has(n.stop_id) && !moved.has(n.stop_id))),
  );
}

/** Restores the day as it was before the split (one transaction, through the outbox). Returns false when Undo is not available. */
export async function writeUndoSplitDrive(db: RumboDb, dayId: string): Promise<boolean> {
  const stored = await db.getMeta<SplitUndo>(splitUndoKey(dayId));
  if (!stored) return false;
  return guardedTransaction(db, stored.tripId, "editor", async () => {
    if ((await readSplitUndoState(db, dayId)) !== "available") return false;
    const undo = (await db.getMeta<SplitUndo>(splitUndoKey(dayId)))!;
    // The sleep stops go first, then the moved stops return last stop first (see writeSplitDrive). Where the apply is
    // not synced yet the moves go back to their old place; once it is, each is queued at the front of what stayed.
    for (const id of undo.createdStops) await enqueueChange(db, "stops", id, {}, { deleted: true });
    for (const s of [...undo.stops].reverse()) {
      const synced = !(await db.outbox.get(outboxKey("stops", s.id)));
      await enqueueChange(db, "stops", s.id, { day_id: s.day_id, position: synced ? undo.retained : s.position });
      await db.stops.update(s.id, { position: s.position });
    }
    for (const d of undo.days) {
      const { id, ...before } = d;
      const now = await db.days.get(id);
      if (!now) continue;
      const diff = Object.fromEntries(Object.entries(before).filter(([k, v]) => ((now[k] as unknown) ?? null) !== v));
      if (Object.keys(diff).length > 0) await enqueueChange(db, "days", id, diff);
    }
    // The server's own changes (a stop leaving a day clears its overnight stop) may move a new day's version first.
    for (const id of undo.createdDays) {
      // `undo_guard`: the server refuses the delete (`split_undo_has_content`) when a photo or GPX track, which this device cannot see, hangs on the day.
      await enqueueChange(db, "days", id, { undo_guard: true }, { deleted: true });
      if (await db.outbox.get(outboxKey("days", id))) await db.outbox.update(outboxKey("days", id), { rebaseOnConflict: true });
    }
    for (const id of undo.createdLodgings) await enqueueChange(db, "lodgings", id, {}, { deleted: true });
    if (undo.lodging) {
      const row = await db.lodgings.get(undo.lodging.id);
      const { id, ...old } = undo.lodging;
      if (row && Object.entries(old).some(([k, v]) => ((row[k] as unknown) ?? null) !== v)) await enqueueChange(db, "lodgings", id, old);
    }
    if (undo.stay) await enqueueChange(db, "stays", undo.stay.id, { nights: undo.stay.nights });
    if (undo.trip && ((await db.trips.get(undo.tripId))?.end_date ?? null) !== undo.trip.end_date) {
      await enqueueChange(db, "trips", undo.tripId, { end_date: undo.trip.end_date });
    }
    // An update of a row that now equals what the server has (the apply never synced) is no change: drop it.
    for (const t of undo.touched) {
      const entry = await db.outbox.get(outboxKey(t.table as never, t.id));
      if (!entry || entry.deleted || entry.base_version === null || !entry.before) continue;
      const before = entry.before;
      if (Object.entries(entry.data).every(([k, v]) => same(before[k], v))) await db.outbox.delete(entry.key);
    }
    await holdUndoSteps(db, undo);
    await db.meta.delete(splitUndoKey(dayId));
    await db.meta.delete(splitHoldKey(dayId));
    return true;
  });
}

/**
 * The server applies one push in table order (lodgings, days, stops), and the days Undo deletes would take their stops
 * with them, so Undo goes in steps (each a push round): the stops move back first; then the day deletes and the restore of day 1; then the days that move back (positions and their
 * lodging); the lodging deletes last (a deleted lodging detaches its days and bumps
 * their versions).
 */
async function holdUndoSteps(db: RumboDb, undo: SplitUndo): Promise<void> {
  const keyOf = (table: "stops" | "days" | "lodgings", id: string) => outboxKey(table, id);
  const stopKeys = undo.stops.map((s) => keyOf("stops", s.id));
  const dayDeletes = undo.createdDays.map((id) => keyOf("days", id));
  const restores: string[] = [];
  const positions: string[] = [];
  for (const d of undo.days) {
    const entry = await db.outbox.get(keyOf("days", d.id));
    if (!entry || entry.deleted) continue;
    // A day that moves back (position) must not shift a new day that is still waiting for its delete: its version would move under that delete.
    if ("position" in entry.data) positions.push(entry.key);
    else restores.push(entry.key);
  }
  // Our own earlier steps bump the versions these rows are based on (deleted days close up positions, stops leaving clear overnight stops).
  const wait = async (keys: string[], after: string[]) => {
    for (const key of keys) if (await db.outbox.get(key)) await db.outbox.update(key, { after, rebaseOnConflict: true });
  };
  await wait([...dayDeletes, ...restores], stopKeys);
  await wait(positions, [...stopKeys, ...dayDeletes]);
  // Nights and end date are only true if every created day goes: the server may refuse one (photos or tracks).
  const deletes = (await db.outbox.bulkGet(dayDeletes)).flatMap((e) => (e ? [e.key] : []));
  const derived = [
    ...(undo.stay ? [[outboxKey("stays", undo.stay.id), "nights"]] : []),
    [outboxKey("trips", undo.tripId), "end_date"],
  ];
  for (const [key, column] of derived) {
    const entry = await db.outbox.get(key);
    if (!entry || !(column in entry.data) || deletes.length === 0) continue;
    await db.outbox.update(key, { after: deletes, rebaseOnConflict: true, voidIfRefused: { [column]: entry.data[column] } });
  }
  await wait(undo.createdLodgings.map((id) => keyOf("lodgings", id)), [...restores, ...positions, ...dayDeletes]);
}
