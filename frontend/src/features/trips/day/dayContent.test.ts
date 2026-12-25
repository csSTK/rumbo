import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { i18n } from "../../../shared/i18n";
import { createFormatters } from "../../../shared/i18n";
import { photosKey } from "../../journal/api";
import { seedTrip, T } from "../quickSetupTestSeed";
import { describeLoss, isEmptyDay, MEDIA_TIMEOUT_MS, readDayContent } from "./dayContent";
import { journalRow, mediaResponse } from "./dayContentTestSeed";

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await db.clearAll();
});

const serve = (photos: Record<string, number> = {}, tracks: string[] = []) =>
  vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(mediaResponse(url, photos, tracks) ?? Response.json({}, { status: 404 }))));
const read = (ids: string[], client = new QueryClient()) => readDayContent(db, client, T, ids);
const say = (content: Awaited<ReturnType<typeof read>>, days = 1) =>
  describeLoss(i18n.getFixedT("en", "day"), createFormatters("en").formatList, content, days);

describe("readDayContent", () => {
  it("finds nothing on a really empty day", async () => {
    await seedTrip();
    serve();
    const content = await read(["d3"]);
    expect(isEmptyDay(content)).toBe(true);
    expect(say(content)).toBe("This day is empty.");
  });

  it("names every kind of thing that goes with the days", async () => {
    await seedTrip();
    await db.days.update("d4", { title: "Cellars", notes: "Book ahead" });
    await db.days.update("d4", { lodging_id: "L2" });
    await db.lodgings.put({ id: "L2", version: 1, deleted_at: null, trip_id: T, place_id: "p-hotel" } as never);
    await db.journal_entries.put(journalRow("j1", "d4"));
    await db.private_notes.put({ id: "n1", version: 1, deleted_at: null, trip_id: T, day_id: "d4", stop_id: null, text: "x" } as never);
    await db.day_absences.put({ id: "a1", version: 1, deleted_at: null, trip_id: T, day_id: "d4", user_id: "u2" } as never);
    serve({ d3: 1, d4: 2 }, ["d4", "d1"]);
    expect(say(await read(["d3", "d4"]), 2)).toBe(
      "This also removes 1 journal note, 3 photos, 1 GPX track, 1 day title, 1 day note, 1 private note of yours, 1 “not joining” mark, and 1 place to sleep.",
    );
  });

  it("ignores deleted rows and a lodging that keeps another day", async () => {
    await seedTrip();
    await db.journal_entries.put({ ...(journalRow("j1", "d1") as object), deleted_at: "2026-11-09T10:00:00Z" } as never);
    serve();
    expect(isEmptyDay(await read(["d1"]))).toBe(true);
  });

  it("is not empty when offline, and keeps the photo count it already knows", async () => {
    await seedTrip();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const client = new QueryClient();
    const unknown = await read(["d3"], client);
    expect(isEmptyDay(unknown)).toBe(false);
    expect(say(unknown)).toBe("Photos and GPX tracks can’t be checked right now. Any on this day are removed with it.");
    client.setQueryData(photosKey(T, "d3"), [{ id: "p1" }]);
    expect(say(await read(["d3"], client))).toContain("This also removes 1 photo.");
  });

  it("needs no request for a day the server has never seen", async () => {
    await seedTrip();
    await db.outbox.put({ key: "days:d3", table: "days", id: "d3", base_version: null, data: {}, rev: 1 } as never);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(isEmptyDay(await read(["d3"]))).toBe(true);
  });

  it("gives up on a slow request and says the photos cannot be checked", async () => {
    await seedTrip();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const started = Date.now();
    const content = await read(["d3"]);
    expect(Date.now() - started).toBeLessThan(MEDIA_TIMEOUT_MS + 2000);
    expect(isEmptyDay(content)).toBe(false);
  });
});

describe("describeLoss for a stay's days, one day and several, in every language", () => {
  const withStuff = { stops: 2, journal: 0, titles: 0, notes: 0, privateNotes: 0, absences: 0, lodgings: 0, photos: 0, tracks: 0 };
  const sayStay = (lng: "de" | "en" | "es" | "fr", days: number, complete: boolean | undefined) => {
    const t = i18n.getFixedT(lng, "day");
    return describeLoss(t, createFormatters(lng).formatList, { ...withStuff, ...(complete === undefined ? {} : { photos: 0, tracks: 0, complete }) } as never, days, "lost.alsoDays");
  };

  it.each([
    ["en", "Deleting the day also removes", "Deleting the days also removes", "If you delete the day,", "If you delete the days,"],
    ["de", "Wenn du den Tag löschst", "Wenn du die Tage löschst", "Wenn du den Tag löschst", "Wenn du die Tage löschst"],
    ["es", "Si eliminas el día,", "Si eliminas los días,", "Si eliminas el día,", "Si eliminas los días,"],
    ["fr", "Supprimer le jour efface", "Supprimer les jours efface", "Si tu supprimes le jour,", "Si tu supprimes les jours,"],
  ] as ["de" | "en" | "es" | "fr", string, string, string, string][])("%s says day for one day and days for several", (lng, alsoOne, alsoMany, stayOne, stayMany) => {
    expect(sayStay(lng, 1, false)).toContain(alsoOne);
    expect(sayStay(lng, 1, false)).toContain(stayOne);
    expect(sayStay(lng, 1, undefined)).toContain(stayOne);
    expect(sayStay(lng, 3, false)).toContain(alsoMany);
    expect(sayStay(lng, 3, false)).toContain(stayMany);
    expect(sayStay(lng, 3, undefined)).toContain(stayMany);
  });
});
