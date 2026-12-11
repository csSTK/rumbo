import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import type { Issue, TravelStyle } from "../api";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedStop } from "../testSeed";
import { DaySheet } from "./DaySheet";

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

async function setup(opts: { role?: "owner" | "editor" | "viewer"; style?: TravelStyle; issues?: Issue[] } = {}) {
  const role = opts.role ?? "editor";
  const style = opts.style ?? "road_trip";
  await seedItinerary({ id: T, title: "Trip", start_date: null, end_date: null, travel_style: style, version: 1, created_at: NOW, updated_at: NOW }, role, [
    { id: "d1", trip_id: T, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [stop("a", 0), stop("b", 1)] },
  ]);
  const fetchMock = vi.fn((_url: unknown, _init?: unknown) => Promise.resolve(Response.json(String(_url).includes("overnight-suggestions") ? SUGGESTION : { code: "nf", message: "no" }, { status: String(_url).includes("overnight-suggestions") ? 200 : 404 })));
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={await readDays(db, T)}
        selectedId="d1"
        onSelect={vi.fn()}
        canEdit={role !== "viewer"}
        role={role}
        legs={await readLegs(db, T)}
        travelStyle={style}
        issues={opts.issues ?? [DRIVE_ISSUE]}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return fetchMock;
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
