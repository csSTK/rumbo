import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../shared/offline/db";
import { setLanguage } from "../../shared/i18n";
import { type DaySchedule, formatDailyBudget, placeSearchQuery, scheduleQuery } from "./api";

describe("formatDailyBudget", () => {
  it("formats EUR with two decimals", () => {
    expect(formatDailyBudget(6000, "EUR")).toBe("€60.00 / day");
  });
  it("formats JPY as whole yen", () => {
    expect(formatDailyBudget(5000, "JPY")).toBe("¥5,000 / day");
  });
});

describe("scheduleQuery", () => {
  const schedule: DaySchedule = { day_id: "d1", day_start: "08:00", stops: [], issues: [] };
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await db.clearAll();
  });

  it("keeps the fetched schedule and serves it after a reload while offline", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(schedule), { status: 200 })));
    await new QueryClient().fetchQuery(scheduleQuery("t1", "d1"));

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    const fresh = new QueryClient(); // a reload: empty in-memory cache
    expect(await fresh.fetchQuery(scheduleQuery("t1", "d1"))).toEqual({ ...schedule, fromCache: true });
  });

  const offline = () => vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  const status = (code: number) =>
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: "x", message: "no" }, { status: code })));
  const seed = async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(schedule)));
    await new QueryClient().fetchQuery(scheduleQuery("t1", "d1"));
  };
  const read = () => new QueryClient().fetchQuery({ ...scheduleQuery("t1", "d1"), retry: false });

  it("flags the stored copy as fromCache", async () => {
    await seed();
    offline();
    expect(await read()).toEqual({ ...schedule, fromCache: true });
  });

  it("is wiped by clearAll (sign-out)", async () => {
    await seed();
    offline();
    expect((await read()).stops).toEqual([]); // served from the store first
    await db.clearAll();
    await expect(read()).rejects.toThrow();
  });

  it.each([403, 404])("a %i answer rejects and drops the stored copy", async (code) => {
    await seed();
    status(code);
    await expect(read()).rejects.toThrow();
    offline();
    await expect(read()).rejects.toThrow();
  });

  it("a 500 answer rejects without serving stale data", async () => {
    await seed();
    status(500);
    await expect(read()).rejects.toThrow();
  });

  it("returns the fresh answer when storing it fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(schedule)));
    vi.spyOn(db, "setMeta").mockRejectedValueOnce(new Error("quota"));
    expect(await read()).toEqual(schedule);
  });
});

describe("placeSearchQuery", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await setLanguage("en");
  });

  it("fetches again after a language change instead of serving old-language results", async () => {
    const fetchMock = vi.fn(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient();
    await setLanguage("en");
    await client.fetchQuery(placeSearchQuery("Wien", null));
    await client.fetchQuery(placeSearchQuery("Wien", null));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await setLanguage("de");
    await client.fetchQuery(placeSearchQuery("Wien", null));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
