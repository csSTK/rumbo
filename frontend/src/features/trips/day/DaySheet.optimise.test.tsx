import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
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

describe("DaySheet optimise order", () => {
  it("offers the action to editors and owners", async () => {
    await setup(UNSORTED(), "owner");
    expect(await screen.findByRole("button", { name: "Optimise order" })).toBeInTheDocument();
  });

  it("hides the action from viewers", async () => {
    await setup(UNSORTED(), "viewer");
    expect(await screen.findByText("Place s1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Optimise order" })).not.toBeInTheDocument();
  });

  it("hides the action with fewer than two untimed stops", async () => {
    await setup([stop("s1", 0, 0), stop("s2", 2, 1, "2026-11-09T10:00:00Z")]);
    expect(await screen.findByText("Place s1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Optimise order" })).not.toBeInTheDocument();
  });

  it("applies the new order through the local store and outbox", async () => {
    await setup(UNSORTED());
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
    await userEvent.click(await screen.findByRole("button", { name: "Optimise order" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(await db.outbox.count()).toBe(0);
  });
});
