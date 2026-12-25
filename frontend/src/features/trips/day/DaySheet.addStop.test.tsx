import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedDay } from "../testSeed";
import { DaySheet } from "./DaySheet";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = { id: T, title: "Trip", start_date: null, end_date: null, travel_style: "city_trip", version: 1, created_at: NOW, updated_at: NOW };
const day = (id: string, position: number): SeedDay => ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [] });
const found = { id: "pl1", name: "Camping Alfa", longitude: -9, latitude: 38, address: "Rua 1", country_code: "PT", timezone: null, category: null };

async function setup(selectedId: string) {
  await seedItinerary(trip, "owner", [day("d1", 0), day("d2", 1)], []);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("/api/places/search")) return Promise.resolve(Response.json([found]));
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const legs = await readLegs(db, T);
  const view = (id: string, days: Awaited<ReturnType<typeof readDays>>) => (
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={days}
        selectedId={id}
        onSelect={vi.fn()}
        canEdit
        role="owner"
        legs={legs}
        travelStyle="city_trip"
        issues={[]}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
        expanded
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view(selectedId, await readDays(db, T)));
  return async (id: string) => rerender(view(id, await readDays(db, T)));
}

describe("DaySheet add stop", () => {
  it("starts the search afresh and enables the add button when another day is selected", async () => {
    const select = await setup("d1");
    const box = await screen.findByRole("searchbox", { name: "Search places" });
    await userEvent.type(box, "camp");
    await userEvent.click(await screen.findByRole("button", { name: "Add Camping Alfa" }));
    await vi.waitFor(async () => expect((await readDays(db, T))[0].stops).toHaveLength(1));
    await select("d1");
    await userEvent.type(box, "camp");
    expect(await screen.findByRole("button", { name: "Added Camping Alfa" })).toBeDisabled();
    await select("d2");
    const next = await screen.findByRole("searchbox", { name: "Search places" });
    expect(next).toHaveValue("");
    await userEvent.type(next, "camp");
    expect(await screen.findByRole("button", { name: "Add Camping Alfa" })).toBeEnabled();
  });
});
