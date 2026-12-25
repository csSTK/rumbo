import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { db as appDb, type RumboDb, type SyncedRow } from "../../../shared/offline/db";
import { outboxKey } from "../../../shared/offline/outbox";
import { useLive } from "../../../shared/offline/useLive";
import { fetchPhotos, fetchTrackDays, photosKey, trackDaysKey, type JournalPhoto } from "../../journal/api";

/**
 * What goes when days are removed. Every writer that deletes a day takes these with it (the server too),
 * so the confirms name them. Only what this device may see is counted: other members' private notes are not here.
 */

/** How long a confirm (or a one-tap removal) waits for the online-only photo and track lists. */
export const MEDIA_TIMEOUT_MS = 1500;

interface LocalContent {
  stops: number;
  journal: number;
  titles: number;
  notes: number;
  privateNotes: number;
  absences: number;
  /** Lodgings that lose their last day. */
  lodgings: number;
  /** The days the server may hold photos or tracks for (never-synced days cannot). */
  onServer: string[];
}

interface Media {
  photos: number;
  tracks: number;
  /** False when the server could not be asked: the counts are only what was already known. */
  complete: boolean;
}

export type DayContent = Omit<LocalContent, "onServer"> & Media;

const live = (row: SyncedRow) => !row.deleted_at;

async function readLocal(db: RumboDb, tripId: string, dayIds: string[]): Promise<LocalContent> {
  const gone = new Set(dayIds);
  const days = (await db.days.bulkGet(dayIds)).filter((d) => d !== undefined);
  const stops = (await db.stops.where("day_id").anyOf(dayIds).toArray()).filter(live);
  const stopIds = new Set(stops.map((s) => s.id));
  const journal = (await db.journal_entries.where("day_id").anyOf(dayIds).toArray()).filter(live);
  const privateNotes = (await db.private_notes.where("trip_id").equals(tripId).toArray()).filter(
    (n) => live(n) && (gone.has(n.day_id as string) || stopIds.has(n.stop_id as string)),
  );
  const absences = (await db.day_absences.where("trip_id").equals(tripId).toArray()).filter((a) => live(a) && gone.has(a.day_id as string));
  const others = (await db.days.where("trip_id").equals(tripId).toArray()).filter((d) => live(d) && !gone.has(d.id));
  const lodgingIds = [...new Set(days.map((d) => d.lodging_id as string | null | undefined).filter((id) => typeof id === "string"))];
  const lodgings = (await db.lodgings.bulkGet(lodgingIds)).filter((l) => l && live(l) && !others.some((d) => d.lodging_id === l.id));
  const onServer: string[] = [];
  for (const id of dayIds) {
    const queued = await db.outbox.get(outboxKey("days", id));
    if (!queued || queued.base_version !== null) onServer.push(id);
  }
  return {
    stops: stops.length,
    journal: journal.length,
    titles: days.filter((d) => d.title).length,
    notes: days.filter((d) => d.notes).length,
    privateNotes: privateNotes.length,
    absences: absences.length,
    lodgings: lodgings.length,
    onServer,
  };
}

async function readMedia(client: QueryClient, tripId: string, dayIds: string[]): Promise<Media> {
  if (dayIds.length === 0) return { photos: 0, tracks: 0, complete: true };
  const countTracks = (withTrack: string[]) => dayIds.filter((id) => withTrack.includes(id)).length;
  if (navigator.onLine) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("slow")), MEDIA_TIMEOUT_MS);
    });
    try {
      const [trackDays, ...photos] = await Promise.race([
        Promise.all([fetchTrackDays(tripId), ...dayIds.map((id) => fetchPhotos(tripId, id))]),
        slow,
      ]);
      return { photos: photos.reduce((n, list) => n + list.length, 0), tracks: countTracks(trackDays), complete: true };
    } catch {
      // Offline after all, slow or failing: fall back to what is already known.
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    photos: dayIds.reduce((n, id) => n + (client.getQueryData<JournalPhoto[]>(photosKey(tripId, id))?.length ?? 0), 0),
    tracks: countTracks(client.getQueryData<string[]>(trackDaysKey(tripId)) ?? []),
    complete: false,
  };
}

export async function readDayContent(db: RumboDb, client: QueryClient, tripId: string, dayIds: string[]): Promise<DayContent> {
  const { onServer, ...local } = await readLocal(db, tripId, dayIds);
  return { ...local, ...(await readMedia(client, tripId, onServer)) };
}

const KINDS = ["stops", "journal", "photos", "tracks", "titles", "notes", "privateNotes", "absences", "lodgings"] as const;

/** The day's local rows as one comparable value: it changes when something is added to or removed from the day. */
export async function localSignature(db: RumboDb, tripId: string, dayId: string): Promise<string> {
  const { onServer: _onServer, ...counts } = await readLocal(db, tripId, [dayId]);
  return JSON.stringify(counts);
}

/** What to say when the day cannot be read: nothing is known, so never "empty". */
export const UNKNOWN_CONTENT: DayContent = {
  stops: 0, journal: 0, titles: 0, notes: 0, privateNotes: 0, absences: 0, lodgings: 0, photos: 0, tracks: 0, complete: false,
};

/** Nothing hangs off the days, and we know it: they can go without asking. */
export const isEmptyDay = (content: Omit<DayContent, keyof Media> & Partial<Media>) =>
  content.complete === true && KINDS.every((kind) => content[kind] === 0);

/** The confirm text for `dayCount` days; `content` without media counts means they are still being checked. */
export function describeLoss(
  t: TFunction<"day">,
  formatList: (items: string[]) => string,
  content: Omit<DayContent, keyof Media> & Partial<Media>,
  dayCount: number,
  intro: "lost.also" | "lost.alsoDays" = "lost.also",
): string {
  const items = KINDS.flatMap((kind) => {
    const count = content[kind] ?? 0;
    return count > 0 ? [t(`lost.${kind}`, { count })] : [];
  });
  const sentences = items.length > 0 ? [t(intro, { items: formatList(items), count: dayCount })] : [];
  // Next to "Keep days" the photos only go if the days are deleted, so these sentences say so.
  const stay = intro === "lost.alsoDays";
  if (content.complete === undefined) sentences.push(t(stay ? "lost.checkingStay" : "lost.checking", { count: dayCount }));
  else if (!content.complete) sentences.push(t(stay ? "lost.unknownStay" : "lost.unknown", { count: dayCount }));
  return sentences.length > 0 ? sentences.join(" ") : t("lost.empty", { count: dayCount });
}

/**
 * The same for a confirm that is already open: the local rows at once, the photos and tracks when they arrive.
 * Undefined until the local store has answered.
 */
export function useDayContent(tripId: string, dayIds: string[]) {
  const client = useQueryClient();
  const key = dayIds.join();
  const local = useLive(() => readLocal(appDb, tripId, dayIds), [tripId, key]);
  const media = useQuery({
    queryKey: ["journal", "dayContent", tripId, local?.onServer],
    queryFn: () => readMedia(client, tripId, local!.onServer),
    enabled: local !== undefined,
    // Asked afresh for every confirm, and also offline (readMedia answers from what is known).
    gcTime: 0,
    networkMode: "always",
  });
  return local && { ...local, ...media.data };
}
