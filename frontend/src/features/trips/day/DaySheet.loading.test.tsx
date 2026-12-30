import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays } from "../local";
import type { Stay } from "../api";
import { seedItinerary, type SeedDay } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";

const staysState = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("../hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks")>();
  return { ...actual, useStays: () => staysState.value as Stay[] | undefined };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  staysState.value = undefined;
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = {
  id: T, title: "Portugal", start_date: null, end_date: null, travel_style: "city_trip", vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
};
const day = (id: string, position: number): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [] }) as SeedDay;

function tree(role: "owner" | "viewer", days: Awaited<ReturnType<typeof readDays>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T} days={days} selectedId={null} onSelect={vi.fn()} canEdit={role !== "viewer"} role={role}
        legs={[]} travelStyle="city_trip" issues={[]} dailyBudget={null} onRetryLegs={vi.fn()} retryingLegs={false}
        onPoiMarkers={vi.fn()} onChargerMarkers={vi.fn()} onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>
  );
}

async function setup(role: "owner" | "viewer" = "owner") {
  await seedItinerary(trip, role, [day("d1", 0)]);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }))));
  const days = await readDays(db, T);
  const view = render(tree(role, days));
  return { view, days, role };
}

describe("itinerary loading placeholder", () => {
  it("shows nothing for the first moments so a fast local read does not flash", async () => {
    await setup();
    expect(screen.queryByTestId("itinerary-skeleton-rows")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("shows skeleton rows with one polite loading message while stays are still loading", async () => {
    await setup();
    expect(await screen.findByTestId("itinerary-skeleton-rows")).toBeInTheDocument();
    const status = screen.getByRole("status");
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(status).toHaveTextContent("Loading…");
  });

  it("replaces the skeleton with the day rows once stays arrive", async () => {
    const { view, days, role } = await setup();
    await screen.findByTestId("itinerary-skeleton-rows");
    staysState.value = [];
    view.rerender(tree(role, days));
    expect(screen.queryByTestId("itinerary-skeleton-rows")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("never shows the skeleton when stays are already known (empty trip, viewer)", async () => {
    staysState.value = [];
    await setup("viewer");
    await new Promise((r) => setTimeout(r, 500));
    expect(screen.queryByTestId("itinerary-skeleton-rows")).not.toBeInTheDocument();
  });
});
