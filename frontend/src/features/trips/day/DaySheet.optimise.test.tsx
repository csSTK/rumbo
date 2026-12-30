import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedDay, type SeedStop } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = { id: T, title: "Trip", start_date: null, end_date: null, travel_style: "city_trip", version: 1, created_at: NOW, updated_at: NOW };

const stop = (id: string, lat: number, position: number, planned: string | null = null): SeedStop => ({
  id,
  position,
  place_id: `p-${id}`,
  place: { id: `p-${id}`, name: `Place ${id}`, longitude: 0, latitude: lat, country_code: "PT" },
  kind: "sight",
  planned_arrival: planned,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: "manual",
  version: 1,
});

async function setup(stops: SeedStop[], role: "owner" | "editor" | "viewer" = "editor") {
  await seedItinerary(trip, role, [{ id: "d1", trip_id: T, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops }]);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "routing_unavailable", message: "no" }, { status: 503 }))));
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
        travelStyle="city_trip"
        issues={[]}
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

const UNSORTED = () => [stop("s1", 0, 0), stop("s2", 2, 1), stop("s3", 1, 2)];

const placeRow = (id: string, name: string, lat: number) => ({ id, name, longitude: 0, latitude: lat, country_code: "PT", version: 1, deleted_at: null });

/** Two days; the selected one holds the unsorted stops. Day 1 carries the given stay and lodging. */
async function setupStart(opts: { lodging: boolean; stay: boolean; origin: boolean; selected: "d1" | "d2" }) {
  const day = (id: string, position: number): SeedDay => ({
    id,
    trip_id: T,
    position,
    title: null,
    notes: null,
    overnight_stop_id: null,
    version: 1,
    stops: opts.selected === id ? UNSORTED() : [],
  });
  await seedItinerary({ ...trip, ...(opts.origin ? { origin_place_id: "p-home" } : {}) }, "editor", [day("d1", 0), day("d2", 1)]);
  await db.places.bulkPut([placeRow("p-home", "Home", -5), placeRow("p-hotel", "Hotel Lisboa", -3), placeRow("p-city", "Old Town", -4)] as never);
  if (opts.stay) {
    await db.stays.put({ id: "st1", trip_id: T, place_id: "p-city", position: 0, nights: 2, notes: null, version: 1, deleted_at: null } as never);
    await db.days.update("d1", { stay_id: "st1" });
    await db.days.update("d2", { stay_id: "st1" });
  }
  if (opts.lodging) {
    await db.lodgings.put({ id: "l1", trip_id: T, place_id: "p-hotel", booking_id: null, notes: null, version: 1, deleted_at: null } as never);
    await db.days.update("d1", { lodging_id: "l1" });
  }
  const fetchMock = vi.fn((..._args: unknown[]) => Promise.resolve(Response.json({ code: "routing_unavailable", message: "no" }, { status: 503 })));
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={await readDays(db, T)}
        selectedId={opts.selected}
        onSelect={vi.fn()}
        canEdit
        role="editor"
        legs={[]}
        travelStyle="city_trip"
        issues={[]}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
  await userEvent.click(await screen.findByRole("button", { name: "Optimise order" }));
  return { dialog: await screen.findByRole("dialog"), fetchMock };
}

const sentBody = (fetchMock: ReturnType<typeof vi.fn>) => {
  const call = fetchMock.mock.calls.find((c) => String(c[0]).includes("travel-matrix")) as unknown as [string, RequestInit] | undefined;
  return call ? JSON.parse(call[1].body as string) : null;
};

describe("DaySheet optimise order start", () => {
  it("starts day 2 at the lodging of day 1 and names it in the preview", async () => {
    const { dialog, fetchMock } = await setupStart({ lodging: true, stay: true, origin: true, selected: "d2" });
    expect(await within(dialog).findByText("Start: Hotel Lisboa")).toBeInTheDocument();
    await vi.waitFor(() => expect(sentBody(fetchMock)).toEqual({ stop_ids: ["s1", "s2", "s3"], start_place_id: "p-hotel" }));
    // the sheet waits for the local store, so no request goes out with a provisional start
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes("travel-matrix"))).toHaveLength(1);
  });

  it("starts day 2 at the stay place when day 1 has no lodging", async () => {
    const { dialog, fetchMock } = await setupStart({ lodging: false, stay: true, origin: true, selected: "d2" });
    expect(await within(dialog).findByText("Start: Old Town")).toBeInTheDocument();
    await vi.waitFor(() => expect(sentBody(fetchMock)?.start_place_id).toBe("p-city"));
  });

  it("starts day 1 at the trip origin", async () => {
    const { dialog, fetchMock } = await setupStart({ lodging: true, stay: true, origin: true, selected: "d1" });
    expect(await within(dialog).findByText("Start: Home")).toBeInTheDocument();
    await vi.waitFor(() => expect(sentBody(fetchMock)?.start_place_id).toBe("p-home"));
  });

  it("shows no start line without any start place", async () => {
    const { dialog } = await setupStart({ lodging: false, stay: false, origin: false, selected: "d1" });
    expect(within(dialog).queryByText(/^Start:/)).not.toBeInTheDocument();
  });
});

describe("DaySheet optimise order", () => {
  it("offers the action to editors and owners", async () => {
    await setup(UNSORTED(), "owner");
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    expect(await screen.findByRole("button", { name: "Optimise order" })).toBeInTheDocument();
  });

  it("hides the action from viewers", async () => {
    await setup(UNSORTED(), "viewer");
    expect(await screen.findByText("Place s1")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    expect(screen.queryByRole("button", { name: "Optimise order" })).not.toBeInTheDocument();
  });

  it("hides the action with fewer than two untimed stops", async () => {
    await setup([stop("s1", 0, 0), stop("s2", 2, 1, "2026-11-09T10:00:00Z")]);
    expect(await screen.findByText("Place s1")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    expect(screen.queryByRole("button", { name: "Optimise order" })).not.toBeInTheDocument();
  });

  it("applies the new order through the local store and outbox", async () => {
    await setup(UNSORTED());
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(await screen.findByRole("button", { name: "Optimise order" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await vi.waitFor(async () => {
      const order = (await db.stops.toArray()).sort((a, b) => (a.position as number) - (b.position as number)).map((s) => s.id);
      expect(order).toEqual(["s1", "s3", "s2"]);
    });
    expect(await db.outbox.get("stops:s3")).toBeDefined();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("changes nothing on Cancel", async () => {
    await setup(UNSORTED());
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(await screen.findByRole("button", { name: "Optimise order" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(await db.outbox.count()).toBe(0);
  });
});
