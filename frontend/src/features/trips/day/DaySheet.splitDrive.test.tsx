import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import type { Issue, TravelStyle } from "../api";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedStop } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";

const stop = (id: string, position: number): SeedStop => ({
  id,
  position,
  place_id: `p-${id}`,
  place: { id: `p-${id}`, name: `Place ${id}`, longitude: 0, latitude: position, country_code: "ES" },
  kind: "sight",
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: "manual",
  version: 1,
});

const DRIVE_ISSUE: Issue = { severity: "warning", day_id: "d1", stop_id: null, code: "drive_time_exceeded", message: "too long", params: { minutes: 700, limit: 480 } };

const place = (id: string, name: string) => ({ id, name, longitude: -3, latitude: 40, address: null, country_code: "ES", timezone: "Europe/Madrid", category: "camp_site", bbox: null });
const SUGGESTION = {
  travel_style: "road_trip",
  limit_minutes: 480,
  total_minutes: 700,
  nights: [{ index: 1, longitude: -3, latitude: 40, drive_minutes: 430, stop_ids: ["a"], candidates: [{ place: place("c1", "Camping Uno"), category: "campsite", distance_m: 1500, services: null, has_charger_nearby: false }] }],
  last_part_minutes: 270,
  last_part_stop_ids: ["b"],
};

async function setup(opts: { role?: "owner" | "editor" | "viewer"; style?: TravelStyle; issues?: Issue[]; hold?: unknown } = {}) {
  const role = opts.role ?? "editor";
  const style = opts.style ?? "road_trip";
  await seedItinerary({ id: T, title: "Trip", start_date: null, end_date: null, travel_style: style, version: 1, created_at: NOW, updated_at: NOW }, role, [
    { id: "d1", trip_id: T, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [stop("a", 0), stop("b", 1)] },
  ]);
  if (opts.hold) await db.setMeta("splitDriveHold:d1", opts.hold);
  const fetchMock = vi.fn((_url: unknown, _init?: unknown) => Promise.resolve(Response.json(String(_url).includes("overnight-suggestions") ? SUGGESTION : { code: "nf", message: "no" }, { status: String(_url).includes("overnight-suggestions") ? 200 : 404 })));
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const days = await readDays(db, T);
  const legs = await readLegs(db, T);
  const ui = (issues: Issue[], issuesFetchedAt?: number, dayList = days, legList = legs) => (
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={dayList}
        selectedId="d1"
        onSelect={vi.fn()}
        canEdit={role !== "viewer"}
        role={role}
        legs={legList}
        travelStyle={style}
        issues={issues}
        issuesFetchedAt={issuesFetchedAt}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>
  );
  const view = render(ui(opts.issues ?? [DRIVE_ISSUE]));
  return Object.assign(fetchMock, { show: (issues: Issue[], at?: number) => view.rerender(ui(issues, at)), withLegs: (legList: typeof legs, at?: number) => view.rerender(ui(opts.issues ?? [DRIVE_ISSUE], at, days, legList)), withExtraDay: () => view.rerender(ui(opts.issues ?? [DRIVE_ISSUE], undefined, [...days, { ...days[0], id: "d9", position: 9 }])) });
}

const openMenu = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
};

describe("DaySheet split this drive", () => {
  it("offers the action in the warning and the day menu and opens the preview from either", async () => {
    const fetchMock = await setup();
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("group", { name: "Night 1" })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: /Camping Uno/ })).toBeChecked();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/days/d1/overnight-suggestions"))).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await openMenu();
    await userEvent.click(screen.getAllByRole("button", { name: "Split this drive" }).find((b) => !b.closest(".warnings"))!);
    expect(await screen.findByRole("group", { name: "Night 1" })).toBeInTheDocument();
  });

  it("applies the split from the warning and then shows Undo in the day", async () => {
    await setup();
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await vi.waitFor(async () => expect(await readDays(db, T)).toHaveLength(2));
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await vi.waitFor(async () => expect(await readDays(db, T)).toHaveLength(1));
  });

  it("keeps Undo reachable after opening a stop and going back", async () => {
    await setup();
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Details for Place a" }));
    await userEvent.click(await screen.findByRole("button", { name: "Back to day" }));
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await vi.waitFor(async () => expect(await readDays(db, T)).toHaveLength(1));
  });

  it("hides both entries after the split while the old warning is still mocked, and brings them back only with fresh data that still has the issue", async () => {
    const view = await setup();
    const fetchMock = view;
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await vi.waitFor(async () => expect(await readDays(db, T)).toHaveLength(2));
    const chip = screen.queryByRole("button", { name: /^Warning: / });
    if (chip) await userEvent.click(chip);
    await openMenu();
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    // Unsynced outbox: even data fetched later does not bring the offer back.
    view.show([DRIVE_ISSUE], Date.now() + 10_000);
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    // The outbox synced; data fetched before that moment still holds it back.
    await db.outbox.clear();
    await vi.waitFor(async () => expect(await db.getMeta<{ syncedAt: number | null }>("splitDriveHold:d1")).toHaveProperty("syncedAt", expect.any(Number)));
    view.show([DRIVE_ISSUE], 1);
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    // Fresh data without the issue shows nothing; with it the offer returns.
    view.show([], Date.now() + 10_000);
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    view.show([DRIVE_ISSUE], Date.now() + 10_000);
    expect((await screen.findAllByRole("button", { name: "Split this drive" })).length).toBeGreaterThan(0);
    // The first preview was the only one fetched and no split dialog is open.
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes("overnight-suggestions"))).toHaveLength(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the offer hidden on feasibility computed before the split days' legs were routed", async () => {
    const view = await setup();
    const placeholder = { from_stop_id: "a", to_stop_id: "b", status: "uncomputed" as const, mode: null, distance_m: null, duration_s: null, geometry: null, toll_countries: [] };
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    view.withLegs([placeholder]);
    await db.outbox.clear();
    await vi.waitFor(async () => expect(await db.getMeta<{ syncedAt: number | null }>("splitDriveHold:d1")).toHaveProperty("syncedAt", expect.any(Number)));
    const syncedAt = (await db.getMeta<{ syncedAt: number }>("splitDriveHold:d1"))!.syncedAt;
    const none = () => expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    // Fresh answer fetched after the sync but while a leg is still unrouted: computed from missing legs, still hidden.
    view.withLegs([placeholder], syncedAt + 1);
    none();
    await new Promise((r) => setTimeout(r, 20));
    // The legs get routed; the answer fetched before that moment is still stale.
    view.withLegs([{ ...placeholder, status: "computed" as const }], syncedAt + 1);
    await new Promise((r) => setTimeout(r, 20));
    none();
    // Fresh data after the recompute without the issue shows nothing, with it the offer returns.
    view.show([], Date.now() + 10_000);
    none();
    view.show([DRIVE_ISSUE], Date.now() + 10_000);
    expect((await screen.findAllByRole("button", { name: "Split this drive" })).length).toBeGreaterThan(0);
  });

  const unrelated = { from_stop_id: "x", to_stop_id: "y", status: "uncomputed" as const, mode: null, distance_m: null, duration_s: null, geometry: null, toll_countries: [] };

  it("offers the split on fresh data although an unrelated leg of the trip stays uncomputed", async () => {
    const view = await setup();
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await db.outbox.clear();
    await vi.waitFor(async () => expect(await db.getMeta<{ syncedAt: number | null }>("splitDriveHold:d1")).toHaveProperty("syncedAt", expect.any(Number)));
    expect((await db.getMeta<{ dayIds: string[] }>("splitDriveHold:d1"))!.dayIds).toHaveLength(2);
    view.withLegs([unrelated], Date.now() + 10_000);
    expect((await screen.findAllByRole("button", { name: "Split this drive" })).length).toBeGreaterThan(0);
  });

  it("keeps waiting for every uncomputed leg with a hold stored before the split days were recorded", async () => {
    const view = await setup({ hold: { appliedAt: Date.now() - 5000, syncedAt: Date.now() - 4000, keys: [] } });
    view.withLegs([unrelated], Date.now() + 10_000);
    await openMenu();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
  });

  // Holds the read of the stored hold markers on a promise; every other key passes through.
  const holdMarkerRead = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = db.getMeta.bind(db);
    vi.spyOn(db, "getMeta").mockImplementation(async (key: string) => {
      if (key.startsWith("splitDriveHold:")) await gate;
      return real(key);
    });
    return release;
  };

  it("never shows the offer on a cold mount with a stored hold marker, not before the marker is read nor after", async () => {
    const release = holdMarkerRead();
    await setup({ hold: { appliedAt: Date.now() - 5000, syncedAt: Date.now() - 4000, keys: [] } });
    await openMenu(); // the marker read is still pending
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
  });

  it("offers the split once the marker read resolves when there is no stored marker", async () => {
    const release = holdMarkerRead();
    await setup();
    await openMenu();
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    release();
    expect((await screen.findAllByRole("button", { name: "Split this drive" })).length).toBeGreaterThan(0);
  });

  it("offers the split when reading the marker fails instead of hiding it for good", async () => {
    const real = db.getMeta.bind(db);
    vi.spyOn(db, "getMeta").mockImplementation(async (key: string) => {
      if (key.startsWith("splitDriveHold:")) throw new Error("storage unavailable");
      return real(key);
    });
    await setup();
    await openMenu();
    expect((await screen.findAllByRole("button", { name: "Split this drive" })).length).toBeGreaterThan(0);
  });

  it("keeps the offer hidden for a response whose request started before the sync", async () => {
    const view = await setup();
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await db.outbox.clear();
    await vi.waitFor(async () => expect(await db.getMeta<{ syncedAt: number | null }>("splitDriveHold:d1")).toHaveProperty("syncedAt", expect.any(Number)));
    const syncedAt = (await db.getMeta<{ syncedAt: number }>("splitDriveHold:d1"))!.syncedAt;
    // The request started before the sync (stamp = request start) but its response arrives after it.
    view.show([DRIVE_ISSUE], syncedAt - 5);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
    view.show([DRIVE_ISSUE], syncedAt + 5);
    expect((await screen.findAllByRole("button", { name: "Split this drive" })).length).toBeGreaterThan(0);
  });

  it("keeps an open preview when the day list changes", async () => {
    const view = await setup();
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    const radio = await screen.findByRole("radio", { name: /Camping Uno/ });
    view.withExtraDay();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(radio).toBeInTheDocument();
  });

  it("offers the split again after Undo while the warning is present", async () => {
    await setup();
    await userEvent.click(await screen.findByRole("button", { name: /^Warning: / }));
    await userEvent.click(screen.getByRole("button", { name: "Split this drive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await vi.waitFor(async () => expect(await readDays(db, T)).toHaveLength(1));
    await openMenu();
    expect((await screen.findAllByRole("button", { name: "Split this drive" })).length).toBeGreaterThan(0);
  });

  it.each([
    ["a viewer", { role: "viewer" as const }],
    ["a city trip", { style: "city_trip" as const }],
    ["a backpacking trip", { style: "backpacking" as const }],
    ["a day without the warning", { issues: [] as Issue[] }],
    ["a warning of another day", { issues: [{ ...DRIVE_ISSUE, day_id: "d2" }] }],
  ])("shows no entry point for %s", async (_name, opts) => {
    await setup(opts);
    await screen.findByRole("button", { name: "More for this day" });
    const chip = screen.queryByRole("button", { name: /^Warning: / });
    if (chip) await userEvent.click(chip);
    await openMenu();
    expect(screen.queryByRole("button", { name: "Split this drive" })).not.toBeInTheDocument();
  });
});
