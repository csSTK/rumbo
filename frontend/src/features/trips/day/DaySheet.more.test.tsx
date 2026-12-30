import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { meQuery } from "../../auth/api";
import { poll } from "../../polls/testUtil";
import { membersQuery } from "../members/api";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedDay, type SeedStop } from "../testSeed";
import type { Issue } from "../api";
import { DaySheet } from "./DaySheet";
import { FETCH_RESULT_TIMEOUT } from "../../../test/waits";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = { id: T, title: "Trip", start_date: null, end_date: null, travel_style: "city_trip", version: 1, created_at: NOW, updated_at: NOW };

const stop = (id: string, lat: number, position: number): SeedStop => ({
  id, position, place_id: `p-${id}`, place: { id: `p-${id}`, name: `Place ${id}`, longitude: 0, latitude: lat, country_code: "PT" },
  kind: "sight", planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: "manual", version: 1,
});
const day = (id: string, position: number, stops: SeedStop[]): SeedDay => ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops });

const json = (body: unknown) => Promise.resolve(Response.json(body));
const AI = { active_provider: "anthropic", providers: [{ provider: "anthropic", status: "valid", hint: null, base_url: null, model: null }] };

interface Opts {
  selectedId?: string;
  afterSeed?: () => Promise<void>;
  style?: "city_trip" | "road_trip";
  tripExtra?: Record<string, unknown>;
  issues?: Issue[];
  legs?: Record<string, unknown>[];
  nearby?: unknown[];
  scrollIntoView?: ReturnType<typeof vi.fn>;
}

async function setup(role: "owner" | "editor" | "viewer", days: SeedDay[], o: Opts = {}) {
  await seedItinerary({ ...trip, travel_style: o.style ?? "city_trip", ...o.tripExtra }, role, structuredClone(days), o.legs ?? []);
  await o.afterSeed?.();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url === "/api/ai-settings") return json(AI);
      if (url.startsWith(`/api/trips/${T}/planner-runs`)) return json([]);
      if (url.includes("/hints")) return json({ anchor: null, options: [], links: [{ kind: "accommodation", provider: "hostelworld", label: "Hostelworld", url: "https://www.hostelworld.com/" }] });
      if (url.startsWith(`/api/trips/${T}/polls`)) return json([poll({ trip_id: T, day_id: "d1" })]);
      if (url.startsWith("/api/places/nearby")) return json(o.nearby ?? []);
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(meQuery.queryKey, { id: "u1", email: "a@x.de", display_name: "Ada", home_currency: "EUR", locale: "en", theme: "system" });
  client.setQueryData(membersQuery(T).queryKey, [
    { user_id: "u1", email: "a@x.de", display_name: "Ada", role: "owner" },
    { user_id: "u2", email: "b@x.de", display_name: "Bo", role: "editor" },
  ]);
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={await readDays(db, T)}
        selectedId={o.selectedId ?? "d1"}
        onSelect={vi.fn()}
        canEdit={role !== "viewer"}
        role={role}
        legs={await readLegs(db, T)}
        travelStyle={o.style ?? "city_trip"}
        issues={o.issues ?? []}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

const DAYS = [day("d1", 0, [stop("s1", 0, 0), stop("s2", 2, 1), stop("s3", 1, 2)]), day("d2", 1, [])];

const museum = { id: "poi-1", name: "Gulbenkian", longitude: -9.15, latitude: 38.73, address: null, country_code: "PT", timezone: null, category: "museum", opening_hours: null, details: {} };
const parking = { id: "poi-p", name: "Stellplatz Seeblick", longitude: -9.3, latitude: 38.79, address: null, country_code: "PT", timezone: null, category: "overnight_parking", opening_hours: null, details: {}, services: null };
const noBed: Issue = { severity: "warning", day_id: "d1", stop_id: null, code: "no_overnight", message: "Day 1 has no place to sleep." };
const evRange: Issue = { severity: "error", day_id: "d1", stop_id: "s2", code: "ev_range", message: "Drive of 40 km exceeds the EV range of 30 km; add a charging stop." };
const driveLeg = { from_stop_id: "s1", to_stop_id: "s2", mode: "drive", distance_m: 40000, duration_s: 2400, geometry: null, toll_countries: [] };

interface Control {
  name: string;
  where: "timeline" | "menu";
  opts?: Opts;
  find: () => Promise<HTMLElement>;
}

/**
 * Every control the opened day showed before the itinerary rewrite, re-derived from the former DaySheet
 * (`git show origin/dev:frontend/src/features/trips/day/DaySheet.tsx`) and its sections: header (rename), warnings
 * and their fix actions (Add hotel, Suggest chargers), stop detail, add stop, the leg rows, Explore with Add to
 * vote, Save to wishlist and Use as lodging, place to sleep, Optimise order, participants, transport, move/delete,
 * Fix this day, budget ideas, the day's votes, private note and the journal (photos, GPX import), plus the day's GPX export.
 */
const FORMER_CONTROLS: Control[] = [
  { name: "Rename day", where: "timeline", find: () => screen.findByRole("button", { name: "Rename Day 1" }) },
  { name: "Add stop search", where: "timeline", find: () => screen.findByRole("searchbox", { name: "Search places" }) },
  { name: "Explore nearby", where: "timeline", find: () => screen.findByText("Explore nearby") },
  { name: "Place to sleep", where: "timeline", find: () => screen.findByRole("group", { name: "Place to sleep" }) },
  { name: "Lodging picker", where: "timeline", find: async () => { await userEvent.click(await screen.findByRole("button", { name: "Add hotel" })); return screen.findByRole("dialog"); } },
  { name: "Day warning", where: "timeline", opts: { issues: [noBed] }, find: () => screen.findByRole("button", { name: /Day 1 has no place to sleep/ }) },
  { name: "Warning fix action (Add hotel)", where: "timeline", opts: { issues: [noBed] }, find: async () => { await userEvent.click(await screen.findByRole("button", { name: /Day 1 has no place to sleep/ })); return within(await screen.findByRole("region", { name: "Warning details" })).findByRole("button", { name: "Add hotel" }); } },
  { name: "Suggest chargers", where: "timeline", opts: { style: "road_trip", issues: [evRange], legs: [driveLeg] }, find: async () => { await userEvent.click(await screen.findByRole("button", { name: /exceeds the EV range/ })); return screen.findByRole("button", { name: "Suggest chargers" }); } },
  { name: "Stop detail", where: "timeline", find: async () => { await userEvent.click(await screen.findByRole("button", { name: "Details for Place s1" })); return screen.findByRole("button", { name: "Back to day" }); } },
  { name: "Add to vote", where: "timeline", opts: { nearby: [museum] }, find: async () => { await userEvent.click(await screen.findByRole("button", { name: "Museums" })); await userEvent.click(await screen.findByRole("button", { name: "More actions for Gulbenkian" }, { timeout: FETCH_RESULT_TIMEOUT })); return screen.findByRole("menuitem", { name: "Add to vote" }); } },
  { name: "Save to wishlist", where: "timeline", opts: { nearby: [museum] }, find: async () => { await userEvent.click(await screen.findByRole("button", { name: "Museums" })); await userEvent.click(await screen.findByRole("button", { name: "More actions for Gulbenkian" }, { timeout: FETCH_RESULT_TIMEOUT })); return screen.findByRole("menuitem", { name: "Save to wishlist" }); } },
  { name: "Use as lodging", where: "timeline", opts: { style: "road_trip", tripExtra: { vehicle_profile: "camper" }, nearby: [parking] }, find: async () => { await userEvent.click(await screen.findByRole("button", { name: "Overnight parking" }, { timeout: 5000 })); await userEvent.click(await screen.findByRole("button", { name: "Details for Stellplatz Seeblick" })); return screen.findByRole("button", { name: "Use as lodging" }); } },
  { name: "Optimise order", where: "menu", find: () => screen.findByRole("button", { name: "Optimise order" }) },
  { name: "Participants", where: "menu", find: () => screen.findByRole("group", { name: "Who joins this day" }) },
  { name: "Day transport list", where: "menu", find: () => screen.findByRole("region", { name: "Transport" }) },
  { name: "Add transport", where: "menu", find: () => screen.findByRole("button", { name: "Add transport" }) },
  { name: "Move earlier", where: "menu", find: () => screen.findByRole("button", { name: "Move day earlier" }) },
  { name: "Move later", where: "menu", find: () => screen.findByRole("button", { name: "Move day later" }) },
  { name: "Delete day", where: "menu", find: () => screen.findByRole("button", { name: "Delete day" }) },
  { name: "Fix this day", where: "menu", find: () => screen.findByRole("button", { name: "Fix this day" }) },
  { name: "Budget ideas", where: "menu", find: () => screen.findByRole("region", { name: "Budget ideas" }) },
  { name: "Votes region", where: "menu", find: () => screen.findByRole("region", { name: "Votes" }) },
  { name: "The day's poll", where: "menu", find: () => screen.findByText("Where do we sleep?") },
  { name: "Private note", where: "menu", find: () => screen.findByRole("textbox", { name: "My private note" }) },
  { name: "Journal note", where: "menu", find: () => screen.findByRole("textbox", { name: "Your note for this day" }) },
  { name: "Photos upload", where: "menu", find: () => screen.findByRole("button", { name: "Add photos" }) },
  { name: "GPX import", where: "menu", find: () => screen.findByRole("button", { name: "Import GPX" }) },
  { name: "GPX export", where: "menu", find: () => screen.findByRole("button", { name: "Export this day as GPX" }) },
];

describe("DaySheet more-for-this-day menu", () => {
  it("keeps the menu tools off the timeline and behind one button", async () => {
    await setup("owner", DAYS);
    await screen.findByRole("searchbox", { name: "Search places" });
    const more = screen.getByRole("button", { name: "More for this day" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Delete day" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "My private note" })).not.toBeInTheDocument();
  });

  it.each(FORMER_CONTROLS)("still reaches $name from the $where", async (c) => {
    await setup("owner", DAYS, c.opts);
    if (c.where === "menu") await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    expect(await c.find()).toBeInTheDocument();
  }, FETCH_RESULT_TIMEOUT * 4);

  it("lists the menu's controls inside the menu region, not the timeline", async () => {
    await setup("owner", DAYS);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    const menu = document.getElementById(screen.getByRole("button", { name: "More for this day" }).getAttribute("aria-controls") ?? "") as HTMLElement;
    expect(within(menu).getByRole("button", { name: "Delete day" })).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Timeline of Day 1" })).queryByRole("button", { name: "Delete day" })).not.toBeInTheDocument();
  });

  it.each([[false, "smooth"], [true, "auto"]])("opens the menu at the budget ideas from the Ideas chip of an empty day (reduced motion %s scrolls %s)", async (reduced, behavior) => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: reduced && q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    await setup("owner", DAYS, { selectedId: "d2" });
    await userEvent.click(await screen.findByRole("button", { name: "Ideas" }));
    expect(screen.getByRole("button", { name: "More for this day" })).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("region", { name: "Budget ideas" })).toBeVisible();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior });
  });

  it("downloads the day's GPX from the local store, also for a viewer", async () => {
    const createObjectURL = vi.fn(() => "blob:day");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await setup("viewer", DAYS);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(await screen.findByRole("button", { name: "Export this day as GPX" }));
    await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
  });

  it("shows the vote tray with the candidate when Add to vote is used while the menu is closed", async () => {
    await setup("owner", DAYS, { nearby: [museum] });
    expect(await screen.findByRole("button", { name: "More for this day" })).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(await screen.findByRole("button", { name: "Museums" }));
    await userEvent.click(await screen.findByRole("button", { name: "More actions for Gulbenkian" }, { timeout: FETCH_RESULT_TIMEOUT }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Add to vote" }));
    const list = await screen.findByRole("list", { name: "Vote candidates" });
    expect(within(list).getByText("Gulbenkian")).toBeVisible();
  }, FETCH_RESULT_TIMEOUT * 4);

  it("asks before deleting the day and keeps the day when cancelled", async () => {
    await setup("owner", DAYS);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete day" }));
    const dialog = await screen.findByRole("alertdialog");
    await vi.waitFor(() => expect(dialog).toHaveTextContent("This also removes 3 stops."));
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect((await readDays(db, T)).map((d) => d.id)).toEqual(["d1", "d2"]);
  });

  it("deletes the day after confirming", async () => {
    await setup("owner", DAYS);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete day" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await vi.waitFor(async () => expect((await readDays(db, T)).map((d) => d.id)).toEqual(["d2"]));
  });

  it("shrinks the stay's nights when its day is deleted after confirming", async () => {
    await setup("owner", [...DAYS, day("d3", 2, [])], { afterSeed: async () => {
      await db.places.put({ id: "p-porto", version: 1, deleted_at: null, name: "Porto", longitude: -8.61, latitude: 41.15, country_code: "PT", timezone: "Europe/Lisbon" });
      await db.stays.put({ id: "st1", trip_id: T, place_id: "p-porto", position: 0, nights: 3, notes: null, version: 1, deleted_at: null });
      for (const id of ["d1", "d2", "d3"]) await db.days.update(id, { stay_id: "st1" });
    } });
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete day" }));
    expect((await db.stays.get("st1"))?.nights).toBe(3);
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await vi.waitFor(async () => expect((await db.stays.get("st1"))?.nights).toBe(2));
  });

  it("gives a viewer the menu with only their own notes and no editing tools", async () => {
    await setup("viewer", DAYS);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    expect(await screen.findByRole("button", { name: "Export this day as GPX" })).toBeEnabled();
    expect(await screen.findByRole("textbox", { name: "My private note" })).toBeEnabled();
    expect(await screen.findByRole("group", { name: "Who joins this day" })).toBeInTheDocument();
    for (const name of ["Delete day", "Move day earlier", "Optimise order", "Fix this day", "Add transport", "Import GPX"]) {
      expect(screen.queryByRole("button", { name }), name).not.toBeInTheDocument();
    }
  });
});

describe("DaySheet charger action gating", () => {
  const roadTrip = { style: "road_trip" as const, legs: [driveLeg] };

  it("offers Suggest chargers on an ev_range warning to editors, not on other warnings", async () => {
    await setup("owner", DAYS, { ...roadTrip, issues: [evRange, noBed] });
    await userEvent.click(await screen.findByRole("button", { name: /exceeds the EV range/ }));
    expect(await screen.findByRole("button", { name: "Suggest chargers" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Day 1 has no place to sleep/ }));
    expect(screen.queryByRole("button", { name: "Suggest chargers" })).not.toBeInTheDocument();
  });

  it("does not offer Suggest chargers to viewers", async () => {
    await setup("viewer", DAYS, { ...roadTrip, issues: [evRange] });
    await userEvent.click(await screen.findByRole("button", { name: /exceeds the EV range/ }));
    expect(await screen.findByRole("region", { name: "Warning details" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Suggest chargers" })).not.toBeInTheDocument();
  });
});
