import { useState } from "react";
import { db } from "../../../shared/offline/db";
import type { PlaceResult, StopKind, StopPatch } from "../api";
import {
  writeAddLodging,
  writeAddStop,
  writeCreateDay,
  writeCreateStay,
  writeDeleteDay,
  writeDeleteLodging,
  writeDeleteStay,
  writeDeleteStop,
  writeMoveDay,
  writeMoveStay,
  writePatchStop,
  writeSetDayTitle,
  writeSetStayNights,
  writeUpdateLodging,
  type LodgingEdit,
} from "../local";

/**
 * Edits for the day view. Every edit is written to the local store and queued for sync, so list
 * and map update at once and the same code serves online and offline; the sync engine pushes it.
 */
export function useDayEdits(tripId: string) {
  const [failed, setFailed] = useState(false);

  async function run<T>(write: () => Promise<T>, { announce = true }: { announce?: boolean } = {}): Promise<T | undefined> {
    try {
      const result = await write();
      setFailed(false);
      return result;
    } catch (error) {
      console.error('Day edit could not be written to the local store', { tripId }, error)
      if (announce) setFailed(true);
      return undefined;
    }
  }

  return {
    /** Appends a day; resolves to its id (undefined when the write failed). */
    newDay: () => run(() => writeCreateDay(db, tripId)),
    moveDay: (dayId: string, position: number) => run(() => writeMoveDay(db, dayId, position)),
    renameDay: (dayId: string, title: string | null) => run(() => writeSetDayTitle(db, dayId, title)),
    removeDay: (dayId: string) => run(() => writeDeleteDay(db, dayId)),
    add: (dayId: string, place: PlaceResult, kind?: StopKind) =>
      run(() => writeAddStop(db, dayId, place, kind)),
    /**
     * Adds a place picked in the day's search field. A refused write is not announced here: the field
     * shows its own failure notice, so the sheet-level `failed` stays unset.
     */
    addFromSearch: (dayId: string, place: PlaceResult, kind?: StopKind) =>
      run(() => writeAddStop(db, dayId, place, kind), { announce: false }),
    /** Adds a stop and moves it to `position` (e.g. right after the stop it follows). */
    addAt: (dayId: string, place: PlaceResult, kind: StopKind, position: number) =>
      run(async () => {
        const id = await writeAddStop(db, dayId, place, kind);
        await writePatchStop(db, id, { position });
        return id;
      }),
    /** Puts the day's stops in `orderedIds` order through the same position writes as manual moves. */
    reorder: (orderedIds: string[]) =>
      run(async () => {
        for (const [i, id] of orderedIds.entries()) {
          if ((await db.stops.get(id))?.position !== i) await writePatchStop(db, id, { position: i });
        }
      }),
    remove: (stopId: string) => run(() => writeDeleteStop(db, stopId)),
    patch: (stopId: string, body: StopPatch) => run(() => writePatchStop(db, stopId, body)),
    addStay: (place: PlaceResult, nights: number) => run(() => writeCreateStay(db, tripId, place, nights)),
    setNights: (stayId: string, nights: number, keepDays?: boolean) =>
      run(() => writeSetStayNights(db, stayId, nights, keepDays)),
    moveStay: (stayId: string, position: number) => run(() => writeMoveStay(db, stayId, position)),
    removeStay: (stayId: string, deleteDays: boolean) => run(() => writeDeleteStay(db, stayId, deleteDays)),
    addLodging: (place: PlaceResult, dayIds: string[], options?: { notes?: string | null; bookingId?: string | null }) =>
      run(() => writeAddLodging(db, tripId, place, dayIds, options)),
    updateLodging: (lodgingId: string, edit: LodgingEdit) => run(() => writeUpdateLodging(db, lodgingId, edit)),
    removeLodging: (lodgingId: string) => run(() => writeDeleteLodging(db, lodgingId)),
    /** The last edit could not be written to this device. */
    failed,
  };
}
