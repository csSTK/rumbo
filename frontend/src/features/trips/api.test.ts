import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../shared/offline/db";
import { setLanguage } from "../../shared/i18n";
import { type DaySchedule, feasibilityQuery, formatDailyBudget, type Issue, placeSearchQuery, scheduleQuery } from "./api";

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

describe("feasibilityQuery", () => {
  const issues: Issue[] = [
    { severity: "warning", day_id: "d1", stop_id: null, code: "low_emission_zone", message: "LEZ", params: { day: 1 } },
  ];
  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.clearAll();
  });
  const offline = () => vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  const read = (trip = "t1") => new QueryClient().fetchQuery({ ...feasibilityQuery(trip), retry: false });
  const seed = async (trip = "t1") => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(issues)));
    await read(trip);
  };

  it("stores the issues per trip and returns the stored list with fromCache when offline", async () => {
    await seed();
    expect(await db.getMeta("feasibility:t1")).toEqual(issues);
    offline();
    const stored = await read();
    expect([...stored]).toEqual(issues);
    expect(stored.fromCache).toBe(true);
  });

  it("stamps a fresh answer with the time its request started, not when it finished", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", vi.fn(async () => { await gate; return Response.json(issues); }));
    const pending = read();
    now.mockReturnValue(5000); // the response arrives later
    release();
    const result = await pending;
    now.mockRestore();
    expect(result.requestedAt).toBe(1000);
  });

  it("does not mark a fresh answer as fromCache", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(issues)));
    expect((await read()).fromCache).toBeUndefined();
  });

  it("keeps the stored lists of different trips apart", async () => {
    await seed("t1");
    offline();
    await expect(read("t2")).rejects.toThrow();
  });

  it("an ApiError is not replaced by the cache", async () => {
    await seed();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: "x", message: "no" }, { status: 422 })));
    await expect(read()).rejects.toThrow();
  });
});
