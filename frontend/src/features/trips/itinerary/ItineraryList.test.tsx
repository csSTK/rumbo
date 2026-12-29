import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { LOCAL_WRITE_TIMEOUT } from "../../../test/waits";
import { useDays } from "../hooks";
import { readDays, readStays, writeSetStayNights } from "../local";
import { seedItinerary, type SeedDay, type SeedStop } from "../testSeed";
import { i18n } from "../../../shared/i18n";
import { StatefulDaySheet as DaySheet } from "./statefulPlan";
import { journalRow, mediaResponse } from "../day/dayContentTestSeed";
import type { Issue } from "../api";
import { readPlanView, type PlanView, writePlanView } from "./planView";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = {
  id: T,
  title: "Portugal",
  start_date: "2026-12-01",
  end_date: "2026-12-03",
  travel_style: "city_trip",
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
};

const stop = (id: string, position: number): SeedStop => ({
  id,
  position,
  place_id: `p-${id}`,
  place: { id: `p-${id}`, name: `Spot ${id}`, longitude: -9, latitude: 38, country_code: "PT" },
  kind: "sight",
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: "manual",
  version: 1,
});

const day = (id: string, position: number, stay: string | null, stops: SeedStop[] = [], title: string | null = null): SeedDay =>
  ({ id, trip_id: T, position, title, notes: null, overnight_stop_id: null, stay_id: stay, version: 1, stops }) as SeedDay;

const place = (id: string, name: string) => ({
  id, version: 1, deleted_at: null, name, longitude: -9, latitude: 38, address: null, country_code: "PT", timezone: null, category: "city",
});
const stayRow = (id: string, place_id: string, position: number, nights: number) => ({
  id, version: 1, trip_id: T, place_id, position, nights, notes: null, deleted_at: null,
});

/** Lisbon (d1, d2; d2 has a stop) then Porto (d3), and a detached d4. */
async function setup(role: "owner" | "editor" | "viewer" = "owner", opts: { selectedId?: string | null; hidePortoPlace?: boolean; style?: "city_trip" | "road_trip" | "backpacking"; origin?: boolean; titled?: boolean; photos?: Record<string, number>; view?: PlanView | null; issues?: Issue[]; oneStay?: boolean; noStays?: boolean; bare?: boolean; undated?: boolean; onQuickSetup?: () => void } = {}) {
  const style = opts.style ?? "city_trip";
  // The stay groups below are written for the day-by-day list; the Cities view has its own tests.
  const view = opts.view === undefined ? "days" : opts.view;
  if (view) writePlanView(T, view);
  await seedItinerary({ ...trip, ...(opts.undated ? { start_date: null, end_date: null } : {}), travel_style: style, ...(opts.origin ? { origin_place_id: "p-ham" } : {}) }, role, [
    day("d1", 0, "A"),
    day("d2", 1, "A", [stop("s2", 0)]),
    day("d3", 2, opts.oneStay ? "A" : "B", [], opts.titled ? "Port cellars" : null),
    day("d4", 3, null),
  ].map((d) => (opts.noStays ? { ...d, stay_id: null } : d)).map((d) => (opts.bare ? { ...d, title: null, stops: [] } : d)));
  await db.places.bulkPut([...(opts.origin ? [place("p-ham", "Hamburg")] : []), place("p-lisbon", "Lisbon"), ...(opts.hidePortoPlace ? [] : [place("p-porto", "Porto")])] as never[]);
  if (!opts.noStays) await db.stays.bulkPut((opts.oneStay ? [stayRow("A", "p-lisbon", 0, 3)] : [stayRow("A", "p-lisbon", 0, 2), stayRow("B", "p-porto", 1, 1)]) as never[]);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("/api/places/search"))
        return Promise.resolve(
          Response.json([{ id: "p-faro", name: "Faro", longitude: -7.9, latitude: 37, address: null, country_code: "PT", timezone: null, category: "city" }]),
        );
      const media = mediaResponse(url, opts.photos);
      if (media) return Promise.resolve(media);
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }),
  );
  const fetchMock = vi.mocked(fetch);
  const onSelect = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sheet = (days: Awaited<ReturnType<typeof readDays>>) => (
    <DaySheet
      tripId={T}
      days={days}
      selectedId={opts.selectedId ?? null}
      onSelect={onSelect}
      canEdit={role !== "viewer"}
      role={role}
      legs={[]}
      travelStyle={style}
      issues={opts.issues ?? []}
      dailyBudget={null}
      onRetryLegs={vi.fn()}
      retryingLegs={false}
      onPoiMarkers={vi.fn()}
      onChargerMarkers={vi.fn()}
      onPollMarkers={vi.fn()}
      onQuickSetup={opts.onQuickSetup}
    />
  );
  // The days follow the local store, as in the trip page, so rows appear and go with the nights.
  const Live = () => {
    const live = useDays(T);
    return live ? sheet(live) : null;
  };
  render(
    <QueryClientProvider client={client}>
      <Live />
    </QueryClientProvider>,
  );
  return { onSelect, fetchMock };
}

// The stay groups appear after a Dexie read and a live-query re-render, which stalls under CPU load.
const header = (name: string) => screen.findByRole("group", { name: `Stay ${name}` }, { timeout: LOCAL_WRITE_TIMEOUT });
const nightsOf = async () => (await readStays(db, T)).map((s) => [s.place.name, s.nights, s.days.length]);

describe("stays in the itinerary", () => {
  it("exposes the day title on the day button, and Day N without one", async () => {
    await setup("owner", { titled: true });
    const porto = await header("Porto");
    const button = within(porto).getByRole("button", { name: "Day 3: Port cellars" });
    expect(button).toHaveTextContent("Port cellars");
    expect(within(await header("Lisbon")).getByRole("button", { name: "Day 1" })).toHaveTextContent("Day 1");
  });

  const searchUrls = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("/api/places/search"));

  it.each(["city_trip", "road_trip", "backpacking"] as const)("asks for cities and areas only and shows the hint on a %s", async (style) => {
    const { fetchMock } = await setup("owner", { style });
    expect(await screen.findByText(/Search a city or area, then add your place to sleep for each night\./)).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search a place to stay" }), "Fa");
    await vi.waitFor(() => expect(searchUrls(fetchMock).length).toBeGreaterThan(0));
    expect(searchUrls(fetchMock).every((u) => u.includes("scope=settlement"))).toBe(true);
  });

  it("shows the price tier badge of the stay country and none for an unknown country", async () => {
    await setup();
    await db.places.update("p-porto", { country_code: "ZZ" });
    const lisbon = await header("Lisbon");
    expect(within(lisbon).getByLabelText("Price level: 3 of 4")).toHaveTextContent("€€€");
    const porto = await header("Porto");
    await waitFor(() => expect(within(porto).queryByLabelText(/Price level/)).not.toBeInTheDocument());
  });

  it("groups days under stay headers with place, nights and date range", async () => {
    await setup();
    const lisbon = await header("Lisbon");
    expect(within(lisbon).getByText("2 nights")).toBeInTheDocument();
    expect(within(lisbon).getByText("Dec 1 – Dec 2, 2026")).toBeInTheDocument();
    expect(within(lisbon).getByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(within(lisbon).getByRole("button", { name: "Day 2" })).toBeInTheDocument();
    const porto = await header("Porto");
    expect(within(porto).getByText("1 night")).toBeInTheDocument();
    expect(within(porto).getByRole("button", { name: "Day 3" })).toBeInTheDocument();
  });

  it("selects a day from its stay group", async () => {
    const { onSelect } = await setup();
    await userEvent.click(within(await header("Porto")).getByRole("button", { name: "Day 3" }));
    expect(onSelect).toHaveBeenCalledWith("d3");
  });

  it("the nights stepper adds and removes day rows of the stay", async () => {
    await setup();
    const porto = await header("Porto");
    expect(within(porto).getAllByRole("button", { name: /^Day \d/ })).toHaveLength(1);
    await userEvent.click(within(porto).getByRole("button", { name: "More nights in Porto" }));
    await vi.waitFor(async () => expect(within(await header("Porto")).getAllByRole("button", { name: /^Day \d/ })).toHaveLength(2), { timeout: LOCAL_WRITE_TIMEOUT });
    await userEvent.click(within(await header("Porto")).getByRole("button", { name: "Fewer nights in Porto" }));
    await vi.waitFor(async () => expect(within(await header("Porto")).getAllByRole("button", { name: /^Day \d/ })).toHaveLength(1), { timeout: LOCAL_WRITE_TIMEOUT });
  });

  it("opens the day a deep link selects, and no other", async () => {
    await setup("owner", { selectedId: "d3" });
    const porto = await header("Porto");
    expect(await within(porto).findByRole("button", { name: "Day 3" })).toHaveAttribute("aria-expanded", "true");
    expect(within(await header("Lisbon")).getByRole("button", { name: "Day 1" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(1);
  });

  it("renders a timeline only for the opened day", async () => {
    await setup("owner", { selectedId: "d2" });
    const lisbon = await header("Lisbon");
    expect(await within(lisbon).findByRole("list", { name: "Timeline of Day 2" })).toBeInTheDocument();
    expect(screen.getAllByRole("list", { name: /^Timeline of / })).toHaveLength(1);
  });

  it("opens and closes a day with the keyboard through aria-expanded", async () => {
    const { onSelect } = await setup("owner", { selectedId: "d2" });
    const lisbon = await header("Lisbon");
    const toggle = await within(lisbon).findByRole("button", { name: "Day 2" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    toggle.focus();
    await userEvent.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("numbers the stays and gives each day row its date tile", async () => {
    await setup();
    const lisbon = await header("Lisbon");
    expect(lisbon.querySelector(".stay__number")).toHaveTextContent("1");
    expect((await header("Porto")).querySelector(".stay__number")).toHaveTextContent("2");
    expect(within(lisbon).getByRole("button", { name: "Day 1" })).toHaveTextContent("Tue");
  });

  it("+ raises the nights at once through the local write", async () => {
    await setup();
    await userEvent.click(within(await header("Porto")).getByRole("button", { name: "More nights in Porto" }));
    await vi.waitFor(async () => expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 2, 2]]), {
      timeout: LOCAL_WRITE_TIMEOUT,
    });
  });

  it("counts five quick taps on + without waiting for a re-render", async () => {
    await setup();
    const more = within(await header("Porto")).getByRole("button", { name: "More nights in Porto" });
    for (let i = 0; i < 5; i++) fireEvent.click(more);
    await vi.waitFor(async () => expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 6, 6]]), {
      timeout: LOCAL_WRITE_TIMEOUT,
    });
  });

  it("- on a day without stops lowers the nights without asking", async () => {
    await setup();
    await db.days.update("d2", { stay_id: "A" });
    await db.stops.clear();
    await userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Fewer nights in Lisbon" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await vi.waitFor(async () => expect(await nightsOf()).toEqual([["Lisbon", 1, 1], ["Porto", 1, 1]]));
  });

  it("- asks first when the removed day has stops, and does nothing on Cancel", async () => {
    await setup();
    await userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Fewer nights in Lisbon" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Deleting the day also removes 1 stop.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]);
    await userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Fewer nights in Lisbon" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(async () => expect(await nightsOf()).toEqual([["Lisbon", 1, 1], ["Porto", 1, 1]]));
  });

  /** Lisbon's last day (d2) with no stops. */
  async function emptyLastDay(opts: Parameters<typeof setup>[1] = {}) {
    await setup("owner", opts);
    await db.days.update("d2", { stay_id: "A" });
    await db.stops.clear();
  }
  const fewer = async () => userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Fewer nights in Lisbon" }));

  it("- asks first when the removed day only has a journal note, and Cancel changes nothing", async () => {
    await emptyLastDay();
    await db.journal_entries.put(journalRow("j1", "d2"));
    await fewer();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Deleting the day also removes 1 journal note.");
    expect(dialog.querySelector("#confirm-message")).toHaveAttribute("aria-live", "polite");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]);
    expect((await db.journal_entries.get("j1"))?.deleted_at).toBeNull();
    expect(await db.outbox.toArray()).toEqual([]);
  });

  it("- asks first when the removed day only has photos, and says how many", async () => {
    await emptyLastDay({ photos: { d2: 3 } });
    await fewer();
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Deleting the day also removes 3 photos.");
    expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]);
  });

  it("- says in general terms that photos cannot be checked when offline", async () => {
    await emptyLastDay();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await fewer();
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("They can’t be checked right now.");
    expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]);
  });

  const keep = () => userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Keep the day without a stay" }));
  const stayOfDays = async () => (await readDays(db, T)).map((d) => [d.id, d.stay_id]);

  it("- can keep the day without a stay, with its title and stops", async () => {
    await setup();
    await db.days.update("d2", { title: "Sintra" });
    await fewer();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Keep the last day, or delete it. Deleting the day also removes 1 stop and 1 day title.");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await keep();
    await vi.waitFor(async () => expect(await nightsOf()).toEqual([["Lisbon", 1, 1], ["Porto", 1, 1]]), { timeout: LOCAL_WRITE_TIMEOUT });
    expect(await stayOfDays()).toEqual([["d1", "A"], ["d2", null], ["d3", "B"], ["d4", null]]);
    expect((await readDays(db, T))[1]).toMatchObject({ title: "Sintra" });
    expect((await db.stops.get("s2"))?.day_id).toBe("d2");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("- asks again instead of keeping the day when a sync adds a night while the question is open", async () => {
    await setup();
    await fewer();
    await screen.findByRole("alertdialog");
    await writeSetStayNights(db, "A", 3);
    await keep();
    await vi.waitFor(() => expect(screen.getByRole("alertdialog")).toHaveTextContent("This day is empty."));
    expect((await readStays(db, T))[0].days).toHaveLength(3);
    expect((await db.days.get("d2"))?.stay_id).toBe("A");
  });

  it("delete stay names the journal notes and photos that go with its days", async () => {
    await setup("owner", { photos: { d1: 2 } });
    await db.journal_entries.put(journalRow("j1", "d2"));
    await userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Delete stay Lisbon" }));
    const dialog = await screen.findByRole("alertdialog");
    await vi.waitFor(() => expect(dialog).toHaveTextContent("Deleting the days also removes 1 stop, 1 journal note, and 2 photos."), { timeout: LOCAL_WRITE_TIMEOUT });
  });

  /** Holds every photo request until `release` is called. */
  function holdPhotos() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/photos")) {
        requested();
        await gate;
      }
      return mediaResponse(url) ?? Response.json({}, { status: 404 });
    }));
    return { release: () => release(), requested };
  }
  const liveDayIds = async () => (await readDays(db, T)).map((d) => d.id);

  it("- asks instead of removing when nights are raised while the day is checked", async () => {
    await emptyLastDay();
    const photos = holdPhotos();
    await fewer();
    await vi.waitFor(() => expect(photos.requested).toHaveBeenCalled());
    await writeSetStayNights(db, "A", 3);
    photos.release();
    const dialog = await screen.findByRole("alertdialog");
    const added = (await readStays(db, T))[0].days[2].id;
    expect(await liveDayIds()).toContain(added);
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(async () => expect(await liveDayIds()).toEqual(["d1", "d2", "d3", "d4"]));
  });

  it("- asks again when a sync adds a night while the confirm is open, then removes only that day", async () => {
    await emptyLastDay();
    await db.journal_entries.put(journalRow("j1", "d2"));
    await fewer();
    const dialog = await screen.findByRole("alertdialog");
    await writeSetStayNights(db, "A", 3);
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(() => expect(screen.getByRole("alertdialog")).toHaveTextContent("This day is empty."));
    expect((await readStays(db, T))[0].days).toHaveLength(3);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(async () => expect(await liveDayIds()).toEqual(["d1", "d2", "d3", "d4"]));
  });

  it("- asks again when the checked day gets content while the confirm is open", async () => {
    await emptyLastDay();
    await db.journal_entries.put(journalRow("j1", "d2"));
    await fewer();
    const dialog = await screen.findByRole("alertdialog");
    await db.journal_entries.put(journalRow("j2", "d2"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(() => expect(dialog).toHaveTextContent("Deleting the day also removes 2 journal notes."));
    expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]);
  });

  it("- asks in general terms and deletes nothing when the day cannot be read", async () => {
    await emptyLastDay();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = vi.spyOn(db.journal_entries, "where").mockImplementation(() => {
      throw new Error("boom");
    });
    await fewer();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("They can’t be checked right now.");
    expect(await liveDayIds()).toEqual(["d1", "d2", "d3", "d4"]);
    // Readable again: the real content is shown before anything goes.
    broken.mockRestore();
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(() => expect(dialog).toHaveTextContent("This day is empty."));
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove night" }));
    await vi.waitFor(async () => expect(await liveDayIds()).toEqual(["d1", "d3", "d4"]));
  });

  it("announces the confirm text politely and words photos as a condition when days can be kept", async () => {
    await setup();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Delete stay Lisbon" }));
    const message = (await screen.findByRole("alertdialog")).querySelector("#stay-delete-message") as HTMLElement;
    expect(message).toHaveAttribute("aria-live", "polite");
    expect(message).toHaveAttribute("aria-atomic", "true");
    await vi.waitFor(() => expect(message).toHaveTextContent("If you delete the days, any photos and GPX tracks on these days are removed with them. They can’t be checked right now."));
  });

  it("- shows its stay as busy and blocks only that stay's plus while the day is checked", async () => {
    await emptyLastDay();
    const photos = holdPhotos();
    await fewer();
    await vi.waitFor(() => expect(photos.requested).toHaveBeenCalled());
    const button = async (place: string, name: string) => within(await header(place)).getByRole("button", { name });
    const minus = await button("Lisbon", "Fewer nights in Lisbon");
    const plus = await button("Lisbon", "More nights in Lisbon");
    expect(minus).toHaveAttribute("aria-busy", "true");
    expect(minus).toBeEnabled();
    expect(plus).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(plus);
    const portoPlus = await button("Porto", "More nights in Porto");
    expect(portoPlus).not.toHaveAttribute("aria-disabled");
    await userEvent.click(portoPlus);
    await vi.waitFor(async () => expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 2, 2]]), { timeout: LOCAL_WRITE_TIMEOUT });
    photos.release();
    await vi.waitFor(async () => expect(await nightsOf()).toEqual([["Lisbon", 1, 1], ["Porto", 2, 2]]), { timeout: LOCAL_WRITE_TIMEOUT });
    expect(await button("Lisbon", "Fewer nights in Lisbon")).not.toHaveAttribute("aria-busy");
  });

  it("disables - at one night", async () => {
    await setup();
    expect(within(await header("Porto")).getByRole("button", { name: "Fewer nights in Porto" })).toBeDisabled();
  });

  it("moves a stay up and down with its days", async () => {
    await setup();
    await userEvent.click(within(await header("Porto")).getByRole("button", { name: "Move Porto up" }));
    // Stays and days are rewritten by separate Dexie writes; wait for both before asserting.
    await vi.waitFor(
      async () => {
        expect((await readStays(db, T)).map((s) => s.place.name)).toEqual(["Porto", "Lisbon"]);
        expect((await readDays(db, T)).map((d) => d.id)).toEqual(["d3", "d1", "d2", "d4"]);
      },
      { timeout: LOCAL_WRITE_TIMEOUT },
    );
    // The rendered buttons follow the live query, so they may lag the stored state.
    await vi.waitFor(
      async () => {
        expect(within(await header("Porto")).getByRole("button", { name: "Move Porto up" })).toBeDisabled();
        expect(within(await header("Lisbon")).getByRole("button", { name: "Move Lisbon down" })).toBeDisabled();
      },
      { timeout: LOCAL_WRITE_TIMEOUT },
    );
  });

  it("adds a stay from a place search with a number of nights", async () => {
    await setup();
    const nights = await screen.findByRole("spinbutton", { name: "Nights" }, { timeout: LOCAL_WRITE_TIMEOUT });
    await userEvent.clear(nights);
    await userEvent.type(nights, "3");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search a place to stay" }), "faro");
    await userEvent.click(await screen.findByRole("button", { name: "Add Faro as a stay" }, { timeout: LOCAL_WRITE_TIMEOUT }));
    await vi.waitFor(
      async () => expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1], ["Faro", 3, 3]]),
      { timeout: LOCAL_WRITE_TIMEOUT },
    );
  });

  it("delete stay can keep the days", async () => {
    await setup();
    await userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Delete stay Lisbon" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep days" }));
    await vi.waitFor(async () => expect((await readStays(db, T)).map((s) => s.place.name)).toEqual(["Porto"]));
    expect((await readDays(db, T)).map((d) => d.id)).toEqual(["d1", "d2", "d3", "d4"]);
  });

  it("delete stay can delete the days too", async () => {
    await setup();
    await userEvent.click(within(await header("Lisbon")).getByRole("button", { name: "Delete stay Lisbon" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete days too" }));
    await vi.waitFor(async () => expect((await readDays(db, T)).map((d) => d.id)).toEqual(["d3", "d4"]));
  });

  it("shows the structure to a viewer without controls", async () => {
    await setup("viewer");
    const lisbon = await header("Lisbon");
    expect(within(lisbon).getByText("2 nights")).toBeInTheDocument();
    expect(within(lisbon).getByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /More nights|Fewer nights|Move Lisbon|Delete stay/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search a place to stay" })).not.toBeInTheDocument();
  });

  it("keeps days of a stay whose place is not on this device reachable", async () => {
    await setup("owner", { hidePortoPlace: true });
    await header("Lisbon");
    expect(screen.queryByRole("group", { name: "Stay Porto" })).not.toBeInTheDocument();
    const other = await screen.findByRole("group", { name: "Other days" });
    expect(within(other).getByRole("button", { name: "Day 3, no stay" })).toBeInTheDocument();
    expect(within(other).getByRole("button", { name: "Day 4, no stay" })).toBeInTheDocument();
  });

  it("disables + at the backend limit of 365 nights", async () => {
    await setup();
    await db.stays.update("A", { nights: 365 });
    await vi.waitFor(async () =>
      expect(within(await header("Lisbon")).getByRole("button", { name: "More nights in Lisbon" })).toBeDisabled(),
    );
    expect(within(await header("Porto")).getByRole("button", { name: "More nights in Porto" })).toBeEnabled();
  });

  it("caps the add-stay nights at 365 and explains a larger number without adding a stay", async () => {
    await setup();
    const nights = await screen.findByRole("spinbutton", { name: "Nights" });
    expect(nights).toHaveAttribute("max", "365");
    await userEvent.clear(nights);
    await userEvent.type(nights, "1000");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search a place to stay" }), "faro");
    const add = await screen.findByRole("button", { name: "Add Faro as a stay" });
    expect(add).toBeDisabled();
    expect(screen.getByText("A stay can have at most 365 nights.")).toBeInTheDocument();
    expect(await nightsOf()).toEqual([["Lisbon", 2, 2], ["Porto", 1, 1]]);
  });
});

const cityButton = async (name: string) => within(await header(name)).getByRole("button", { name: new RegExp(`^${name}`) });
const dayButtons = () => screen.queryAllByRole("button", { name: /^Day \d/ });

describe("the Cities view", () => {
  it("starts with every city folded and no day rows of a stay in the DOM when there are two stays and no choice", async () => {
    await setup("owner", { view: null });
    expect(await cityButton("Lisbon")).toHaveAttribute("aria-expanded", "false");
    expect(await cityButton("Porto")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Day 1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Day 3" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Plan view" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cities" })).toHaveAttribute("aria-pressed", "true");
  });

  it("ties the card button to its body with aria-controls and names the city", async () => {
    await setup("owner", { view: "cities" });
    const lisbon = await cityButton("Lisbon");
    const body = lisbon.getAttribute("aria-controls");
    expect(body).toBeTruthy();
    expect(document.getElementById(body!)).toBeInTheDocument();
    expect(lisbon).toHaveAccessibleName(/Lisbon/);
  });

  it("unfolds a city in place, folds the other one, and folds it again with a second tap", async () => {
    await setup("owner", { view: "cities" });
    await userEvent.click(await cityButton("Lisbon"));
    expect(await screen.findByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Day 2" })).toBeInTheDocument();
    await userEvent.click(await cityButton("Porto"));
    expect(await screen.findByRole("button", { name: "Day 3" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Day 1" })).not.toBeInTheDocument();
    expect(await cityButton("Lisbon")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(await cityButton("Porto"));
    expect(screen.queryByRole("button", { name: "Day 3" })).not.toBeInTheDocument();
  });

  it("closes the open day when its city is folded", async () => {
    const { onSelect } = await setup("owner", { view: "cities", selectedId: "d2" });
    const lisbon = await cityButton("Lisbon");
    await waitFor(() => expect(lisbon).toHaveAttribute("aria-expanded", "true"));
    await userEvent.click(lisbon);
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("unfolds the city of the day that is opened from outside", async () => {
    await setup("owner", { view: "cities", selectedId: "d3" });
    expect(await within(await header("Porto")).findByRole("button", { name: "Day 3" })).toHaveAttribute("aria-expanded", "true");
    expect(await cityButton("Porto")).toHaveAttribute("aria-expanded", "true");
    expect(await cityButton("Lisbon")).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps an open day open when the view is switched", async () => {
    await setup("owner", { view: "cities", selectedId: "d3" });
    await userEvent.click(await screen.findByRole("button", { name: "Day by day" }));
    expect(await screen.findByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Day 3" })).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(screen.getByRole("button", { name: "Cities" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Day 1" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Day 3" })).toHaveAttribute("aria-expanded", "true");
  });

  it("warns on a folded city that has open nights and counts its day issues", async () => {
    const issue = (day_id: string, code: string): Issue => ({ severity: "warning", day_id, stop_id: null, code, message: "m" }) as Issue;
    await setup("owner", { view: "cities", issues: [issue("d1", "day_overfull"), issue("d2", "day_overfull")] });
    const lisbon = await cityButton("Lisbon");
    expect(lisbon).toHaveTextContent(/without a place to sleep/);
    expect(lisbon).toHaveTextContent(/2 warnings/);
    expect(await cityButton("Porto")).not.toHaveTextContent(/warnings?$/);
  });

  it("hides the stepper and Add hotel until the city is unfolded", async () => {
    await setup("owner", { view: "cities" });
    await cityButton("Lisbon");
    expect(screen.queryByRole("button", { name: "More nights in Lisbon" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add hotel" })).not.toBeInTheDocument();
    await userEvent.click(await cityButton("Lisbon"));
    expect(await screen.findByRole("button", { name: "More nights in Lisbon" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add hotel" })).toBeInTheDocument();
  });

  it("shows days without a stay in both views", async () => {
    await setup("owner", { view: "cities" });
    expect(await screen.findByRole("button", { name: "Day 4, no stay" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Day by day" }));
    expect(await screen.findByRole("button", { name: "Day 4, no stay" })).toBeInTheDocument();
  });

  it("Day by day lists every day and remembers the choice for the trip", async () => {
    await setup("owner", { view: "cities" });
    await userEvent.click(await screen.findByRole("button", { name: "Day by day" }));
    expect(await screen.findByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(dayButtons().length).toBeGreaterThanOrEqual(4);
    expect(readPlanView(T)).toBe("days");
  });

  it("starts in Cities, unfolded, with one stay and shows no switch without stays", async () => {
    await setup("owner", { view: null, oneStay: true });
    expect(await screen.findByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(await cityButton("Lisbon")).toHaveAttribute("aria-expanded", "true");
  });

  it("shows no switch when the trip has no stays", async () => {
    await setup("owner", { view: null, noStays: true });
    expect(await screen.findByRole("button", { name: /^Day 1/ })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Plan view" })).not.toBeInTheDocument();
  });

  it("works when storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await setup("owner", { view: null });
    await userEvent.click(await cityButton("Lisbon"));
    expect(await screen.findByRole("button", { name: "Day 1" })).toBeInTheDocument();
  });

  it("lets a viewer switch, fold and unfold without edit controls", async () => {
    await setup("viewer", { view: "cities" });
    await userEvent.click(await cityButton("Lisbon"));
    expect(await screen.findByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /More nights|Fewer nights|Move Lisbon|Delete stay|Add hotel/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Day by day" }));
    expect(await screen.findByRole("button", { name: "Day 3" })).toBeInTheDocument();
  });
});

describe("trip origin in the itinerary", () => {
  it("lists Start and Back rows around the stays when an origin is set", async () => {
    await setup("owner", { origin: true });
    expect(await screen.findByRole("group", { name: "Start: Hamburg" })).toBeInTheDocument();
    const rows = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label")).filter((l) => /^(Start:|Back to|Stay )/.test(l ?? ""));
    expect(rows[0]).toBe("Start: Hamburg");
    expect(rows.indexOf("Back to Hamburg")).toBeGreaterThan(rows.indexOf("Stay Porto"));
  });

  it("shows no start or return row without an origin", async () => {
    await setup("owner");
    await header("Lisbon");
    expect(screen.queryByRole("group", { name: /^Start:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /^Back to/ })).not.toBeInTheDocument();
  });

  it("shows the rows to a viewer without any edit control on them", async () => {
    await setup("viewer", { origin: true });
    const start = await screen.findByRole("group", { name: "Start: Hamburg" });
    expect(within(start).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Back to Hamburg" })).toBeInTheDocument();
  });

  it("puts a transfer bar from the origin first, one between the stays and one back to the origin last", async () => {
    await setup("owner", { origin: true });
    const start = await screen.findByRole("group", { name: "Start: Hamburg" });
    expect(within(start).getByRole("group", { name: "Transfer from Hamburg to Lisbon" })).toBeInTheDocument();
    const bars = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label")).filter((l) => (l ?? "").startsWith("Transfer from"));
    expect(bars).toEqual(["Transfer from Hamburg to Lisbon", "Transfer from Lisbon to Porto", "Transfer from Porto to Hamburg"]);
    const back = screen.getByRole("group", { name: "Back to Hamburg" });
    expect(within(back).getByRole("group", { name: "Transfer from Porto to Hamburg" })).toBeInTheDocument();
  });

  it("shows the bar between stays without an origin and gives a viewer no Add button", async () => {
    await setup("viewer");
    const bar = await screen.findByRole("group", { name: "Transfer from Lisbon to Porto" });
    expect(bar).toHaveTextContent("No transport booked");
    expect(screen.queryByRole("button", { name: /^Add transport( from .+ to .+)?$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /Transfer from .* to Hamburg/ })).not.toBeInTheDocument();
  });

  it("shows a booked flight on the gap with mode, date and times and no warning", async () => {
    await setup("owner");
    await db.places.bulkPut([
      { ...place("p-lisbon", "Lisbon"), timezone: "Europe/Lisbon" },
      { ...place("p-porto", "Porto"), timezone: "Europe/Lisbon" },
    ] as never[]);
    await db.bookings.put({
      id: "b-fl", version: 1, trip_id: T, stop_id: null, type: "flight", provider: null, confirmation_code: null,
      starts_at: "2026-12-02T20:00:00Z", ends_at: "2026-12-03T07:30:00Z", start_place_id: "p-lisbon", end_place_id: "p-porto",
      price_minor: null, currency: null, details: { flight_number: "TP 1" }, has_attachment: false, source: "manual", deleted_at: null,
    } as never);
    const bar = await screen.findByRole("group", { name: "Transfer from Lisbon to Porto" });
    await within(bar).findByText(/Flight TP 1/);
    expect(bar).toHaveTextContent("12/02/2026");
    expect(bar).toHaveTextContent("Departs 20:00");
    expect(bar).toHaveTextContent("Arrives 07:30 +1");
    expect(bar).not.toHaveTextContent("No transport booked");
    expect(within(bar).queryByRole("button")).not.toBeInTheDocument();
  });

  it("keeps an unrelated ferry on the travel day after the last stay out of the return transfer but lists it under Travel days", async () => {
    await setup("owner", { origin: true });
    await db.places.bulkPut([{ ...place("p-a", "Setúbal"), timezone: "Europe/Lisbon" }, { ...place("p-b", "Tróia"), timezone: "Europe/Lisbon" }] as never[]);
    await db.bookings.put({
      id: "b-ferry", version: 1, trip_id: T, stop_id: null, type: "ferry", provider: null, confirmation_code: null,
      starts_at: "2026-12-04T09:00:00Z", ends_at: "2026-12-04T09:30:00Z", start_place_id: "p-a", end_place_id: "p-b",
      price_minor: null, currency: null, details: { route_number: "F1" }, has_attachment: false, source: "manual", deleted_at: null,
    } as never);
    const travel = await screen.findByRole("group", { name: "Travel days" });
    expect((await within(travel).findAllByText(/F1/)).length).toBeGreaterThan(0);
    const bar = screen.getByRole("group", { name: "Transfer from Porto to Hamburg" });
    expect(bar).toHaveTextContent("No transport booked");
    expect(bar).not.toHaveTextContent("F1");
  });

  it("shows a travel day's transport once, in the transfer bar it belongs to, not again under Travel days", async () => {
    await setup("owner", { origin: true });
    await db.places.bulkPut([{ ...place("p-ham", "Hamburg"), timezone: "Europe/Lisbon" }, { ...place("p-porto", "Porto"), timezone: "Europe/Lisbon" }] as never[]);
    // Leaves Porto on the detached travel day after the last stay: it is the return transfer to the origin.
    await db.bookings.put({
      id: "b-back", version: 1, trip_id: T, stop_id: null, type: "flight", provider: null, confirmation_code: null,
      starts_at: "2026-12-04T09:00:00Z", ends_at: "2026-12-04T11:00:00Z", start_place_id: "p-porto", end_place_id: "p-ham",
      price_minor: null, currency: null, details: { flight_number: "TP 9" }, has_attachment: false, source: "manual", deleted_at: null,
    } as never);
    const bar = await screen.findByRole("group", { name: "Transfer from Porto to Hamburg" });
    await within(bar).findByText(/Flight TP 9/);
    expect(bar).toHaveTextContent("Departs 09:00");
    expect(screen.getByRole("group", { name: "Travel days" })).toBeInTheDocument();
    expect(screen.getAllByText(/TP 9/)).toHaveLength(1);
    expect(screen.getAllByText(/Departs 09:00/)).toHaveLength(1);
  });

  it("opens the lodging picker on the first open night when it lies outside every stay", async () => {
    await setup("owner");
    await header("Lisbon");
    await db.days.update("d1", { stay_id: null } as never);
    await waitFor(() => expect(within(screen.getByRole("group", { name: "Stay Lisbon" })).queryByRole("button", { name: "Day 1" })).not.toBeInTheDocument());
    const open = await screen.findByRole("button", { name: /without a bed/ }, { timeout: LOCAL_WRITE_TIMEOUT });
    await userEvent.click(open);
    expect(await screen.findByRole("heading", { name: "Place to sleep" })).toBeInTheDocument();
  });

  it("opens the lodging picker for the stay when the first open night lies inside it", async () => {
    await setup("owner");
    await header("Lisbon");
    await userEvent.click(await screen.findByRole("button", { name: /without a bed/ }));
    expect(await screen.findByRole("heading", { name: "Place to sleep" })).toBeInTheDocument();
  });

  it("shows no bar before the first stay with days when there is no origin, as readiness counts no gap there", async () => {
    await setup("owner");
    await db.stays.put(stayRow("Z", "p-faro", -1, 0) as never);
    await db.places.put(place("p-faro", "Faro") as never);
    await header("Lisbon");
    expect(screen.queryByRole("group", { name: "Transfer" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("group", { name: /^Transfer/ }).map((g) => g.getAttribute("aria-label"))).toEqual(["Transfer from Lisbon to Porto"]);
  });

  it.each(["city_trip", "backpacking"] as const)("offers cheap transport links on a stay transfer of a %s trip with the names and the date of the next stay", async (style) => {
    await setup("viewer", { style });
    const bar = await screen.findByRole("group", { name: "Transfer from Lisbon to Porto" });
    const links = within(bar).getByRole("group", { name: "Cheap transport from Lisbon to Porto" });
    expect(within(links).getByText("Find cheap transport")).toBeInTheDocument();
    for (const name of ["Rome2rio", "Omio", "FlixBus", "Google Maps"]) {
      const link = within(links).getByRole("link", { name: new RegExp(name) });
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    expect(within(links).getByRole("link", { name: /Rome2rio/ })).toHaveAttribute("href", "https://www.rome2rio.com/map/Lisbon/Porto");
    // The trip (start date) loads in its own query after the stays, so the links first render without the date.
    await waitFor(() => {
      expect(within(links).getByRole("link", { name: /Omio/ }).getAttribute("href")).toContain("departure_date=2026-12-03");
      expect(within(links).getByRole("link", { name: /FlixBus/ }).getAttribute("href")).toContain("rideDate=03.12.2026");
    });
  });

  it("keeps the cheap transport links when a transport is booked on the transfer", async () => {
    await setup("owner");
    await db.bookings.put({
      id: "b-fl", version: 1, trip_id: T, stop_id: null, type: "flight", provider: null, confirmation_code: null,
      starts_at: "2026-12-02T20:00:00Z", ends_at: "2026-12-03T07:30:00Z", start_place_id: "p-lisbon", end_place_id: "p-porto",
      price_minor: null, currency: null, details: { flight_number: "TP 1" }, has_attachment: false, source: "manual", deleted_at: null,
    } as never);
    const bar = await screen.findByRole("group", { name: "Transfer from Lisbon to Porto" });
    await within(bar).findByText(/Flight TP 1/);
    expect(within(bar).getByRole("link", { name: /Omio/ })).toBeInTheDocument();
  });

  it("shows no cheap transport links on a road trip or on transfers to and from the origin", async () => {
    await setup("owner", { style: "road_trip", origin: true });
    await screen.findByRole("group", { name: "Transfer from Lisbon to Porto" });
    expect(screen.queryByRole("link", { name: /Omio/ })).not.toBeInTheDocument();
  });

  it("shows cheap transport links only between the stays when a city trip has an origin", async () => {
    await setup("owner", { origin: true });
    await screen.findByRole("group", { name: "Transfer from Lisbon to Porto" });
    expect(screen.getAllByRole("group", { name: /^Cheap transport from/ }).map((g) => g.getAttribute("aria-label"))).toEqual(["Cheap transport from Lisbon to Porto"]);
  });

  it("words the cheap transport links in German", async () => {
    await i18n.changeLanguage("de");
    await setup("owner");
    expect(await screen.findByRole("group", { name: "Günstiger Transport von Lisbon nach Porto" })).toBeInTheDocument();
    expect(screen.getByText("Günstigen Transport finden")).toBeInTheDocument();
  });
});

describe("a planned trip without stays", () => {
  const hint = () => screen.findByRole("region", { name: "See your plan by city" }, { timeout: LOCAL_WRITE_TIMEOUT });
  const noHint = () => expect(screen.queryByRole("region", { name: "See your plan by city" })).not.toBeInTheDocument();

  it("tells an editor how to get the city view, with one button that opens Quick setup", async () => {
    const onQuickSetup = vi.fn();
    await setup("editor", { view: null, noStays: true, onQuickSetup });
    const card = await hint();
    expect(card).toHaveTextContent("Your days are kept and filled in order.");
    // The card replaces the readiness line's own entry.
    expect(screen.queryByRole("button", { name: "Set up your route" })).not.toBeInTheDocument();
    expect(onQuickSetup).not.toHaveBeenCalled();
    await userEvent.click(within(card).getByRole("button", { name: "Add cities and nights" }));
    expect(onQuickSetup).toHaveBeenCalledTimes(1);
  });

  it("sits above the days", async () => {
    await setup("owner", { view: null, noStays: true, onQuickSetup: vi.fn() });
    const card = await hint();
    const first = screen.getByRole("button", { name: /^Day 1/ });
    expect(card.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows for days that only have a title", async () => {
    await setup("owner", { view: null, noStays: true, bare: false, titled: true, onQuickSetup: vi.fn() });
    expect(await hint()).toBeInTheDocument();
  });

  it("does not promise to fill the days of a trip without a start date", async () => {
    await setup("owner", { view: null, noStays: true, undated: true, onQuickSetup: vi.fn() });
    const card = await hint();
    expect(card).toHaveTextContent("Set a start date first");
    expect(card).not.toHaveTextContent("filled in order");
  });

  it("keeps the readiness line while the days are still empty", async () => {
    await setup("owner", { view: null, noStays: true, bare: true, onQuickSetup: vi.fn() });
    expect(await screen.findByRole("button", { name: "Set up your route" })).toBeInTheDocument();
    noHint();
  });

  it("shows nothing on a trip that has stays", async () => {
    await setup("owner", { view: "days", onQuickSetup: vi.fn() });
    await header("Lisbon");
    noHint();
  });

  it("gives a viewer no card and no control", async () => {
    await setup("viewer", { view: null, noStays: true, onQuickSetup: vi.fn() });
    expect(await screen.findByText("No route yet")).toBeInTheDocument();
    noHint();
    expect(screen.queryByRole("button", { name: /Add cities and nights|Set up your route/ })).not.toBeInTheDocument();
  });

  it.each([
    ["de", "Plan nach Städten ansehen", "Städte und Nächte hinzufügen"],
    ["es", "Ve tu plan por ciudades", "Añadir ciudades y noches"],
    ["fr", "Voir ton programme par ville", "Ajouter villes et nuits"],
  ])("is worded in %s", async (language, title, action) => {
    await i18n.changeLanguage(language);
    try {
      await setup("owner", { view: null, noStays: true, onQuickSetup: vi.fn() });
      const card = await screen.findByRole("region", { name: title }, { timeout: LOCAL_WRITE_TIMEOUT });
      expect(within(card).getByRole("button", { name: action })).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});
