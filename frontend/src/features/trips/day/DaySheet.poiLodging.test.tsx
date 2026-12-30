import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays } from "../local";
import { seedItinerary, type SeedStop } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = { id: T, title: "Trip", start_date: null, end_date: null, travel_style: "road_trip", vehicle_profile: "camper", version: 1, created_at: NOW, updated_at: NOW };
const stop: SeedStop = {
  id: "s1",
  position: 0,
  place_id: "p-s1",
  place: { id: "p-s1", name: "Lisbon", longitude: -9.1, latitude: 38.7, country_code: "PT" },
  kind: "sight",
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: "manual",
  version: 1,
};
const parking = { id: "poi-p", name: "Stellplatz Seeblick", longitude: -9.3, latitude: 38.79, address: null, country_code: "PT", timezone: null, category: "overnight_parking", opening_hours: null, details: {}, services: null };

async function setup(role: "editor" | "viewer") {
  const day = (id: string, position: number, stops: SeedStop[]) => ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops });
  await seedItinerary(trip, role, [day("d1", 0, [stop]), day("d2", 1, [])]);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(String(url).startsWith("/api/places/nearby") ? Response.json([parking]) : Response.json({ code: "x", message: "no" }, { status: 503 })),
    ),
  );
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
        legs={[]}
        travelStyle="road_trip"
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
  await userEvent.click(await screen.findByRole("button", { name: "Overnight parking" }, { timeout: 5000 }));
  await userEvent.click(await screen.findByRole("button", { name: "Details for Stellplatz Seeblick" }));
}

vi.setConfig({ testTimeout: 15000 });

describe("DaySheet overnight parking as lodging", () => {
  it("writes a lodging for the chosen day with the POI place id through the outbox", async () => {
    await setup("editor");
    await userEvent.selectOptions(screen.getByLabelText("Add to"), "d2");
    await userEvent.click(screen.getByRole("button", { name: "Use as lodging" }));
    await vi.waitFor(async () => expect(await db.lodgings.count()).toBe(1));
    const lodgings = (await db.lodgings.toArray()).filter((l) => !l.deleted_at);
    expect(lodgings).toHaveLength(1);
    expect(lodgings[0].place_id).toBe("poi-p");
    expect(await db.outbox.get(`lodgings:${lodgings[0].id}`)).toBeDefined();
    expect((await db.days.get("d2"))?.lodging_id).toBe(lodgings[0].id);
    expect((await db.days.get("d1"))?.lodging_id ?? null).toBeNull();
  });

  it("offers no Use as lodging to viewers", async () => {
    await setup("viewer");
    expect(screen.queryByRole("button", { name: "Use as lodging" })).not.toBeInTheDocument();
  });
});
