import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays } from "../local";
import { seedItinerary, type SeedDay } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, params, className }: { children: React.ReactNode; to: string; params?: Record<string, string>; className?: string }) => (
    <a href={to.replace(/\$(\w+)/g, (_, k: string) => params?.[k] ?? "")} className={className}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = {
  id: T, title: "Beijing", start_date: "2027-06-01", end_date: "2027-06-04", travel_style: "city_trip", vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
};
const day = (id: string, position: number, stay: string | null = null): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, stay_id: stay, version: 1, stops: [] }) as SeedDay;
const place = (id: string, name: string, timezone: string) => ({
  id, version: 1, deleted_at: null, name, longitude: 0, latitude: 0, address: null, country_code: "XX", timezone, category: "city",
});
const flight = {
  id: "b1", version: 1, deleted_at: null, trip_id: T, stop_id: null, type: "flight", provider: "Lufthansa", confirmation_code: null,
  starts_at: "2027-06-01T16:40:00Z", // 18:40 Hamburg
  ends_at: "2027-06-02T02:55:00Z", // 10:55 Beijing, next day
  start_place_id: "p-ham", end_place_id: "p-pek", price_minor: null, currency: null, details: { flight_number: "LH 720" },
  has_attachment: false, source: "manual", traveller_ids: [],
};

async function setup(selectedId: string | null, role: "owner" | "viewer" = "owner", layout: "before" | "between" | "after" = "before") {
  // before: d1 + d2 are travel days, d3 is in the Beijing stay.
  // between: Hamburg stay (d1), travel day d2, Beijing stay (d3). after: Hamburg stay (d1), Beijing stay (d2), travel day d3.
  const days = {
    before: [day("d1", 0), day("d2", 1), day("d3", 2, "st1")],
    between: [day("d1", 0, "st0"), day("d2", 1), day("d3", 2, "st1")],
    after: [day("d1", 0, "st0"), day("d2", 1, "st1"), day("d3", 2)],
  }[layout];
  await seedItinerary(trip, role, days);
  await db.places.bulkPut([place("p-ham", "Hamburg", "Europe/Berlin"), place("p-pek", "Beijing", "Asia/Shanghai")] as never[]);
  await db.stays.put({ id: "st1", trip_id: T, place_id: "p-pek", position: layout === "before" ? 0 : 1, nights: 1, notes: null, version: 1, deleted_at: null } as never);
  if (layout !== "before") await db.stays.put({ id: "st0", trip_id: T, place_id: "p-ham", position: 0, nights: 1, notes: null, version: 1, deleted_at: null } as never);
  // In the 'after' layout the flight departs on d3 (the travel day after the last stay).
  await db.bookings.put((layout === "after" ? { ...flight, starts_at: "2027-06-03T16:40:00Z", ends_at: "2027-06-04T02:55:00Z" } : flight) as never);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }))));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DaySheet
        tripId={T}
        days={await readDays(db, T)}
        selectedId={selectedId}
        onSelect={vi.fn()}
        canEdit={role !== "viewer"}
        role={role}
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
}

describe("day view transport", () => {
  it("shows the departure in the start place's zone, links to the booking and labels a travel day", async () => {
    await setup("d1");
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    const section = await screen.findByRole("region", { name: "Transport" });
    const link = await within(section).findByRole("link", { name: /Departs 18:40 Hamburg/ });
    expect(link).toHaveAttribute("href", `/trips/${T}/bookings/b1`);
    expect(within(section).getByText("LH 720")).toBeInTheDocument();
    expect(within(section).getByText("Travel day")).toBeInTheDocument();
  });

  it("shows the arrival with local time, the +1 marker and the place", async () => {
    await setup("d2");
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    const link = await screen.findByRole("link", { name: /Arrives 10:55 \+1 Beijing/ });
    expect(link).toHaveAttribute("href", `/trips/${T}/bookings/b1`);
  });

  it("replaces the empty lodging prompt with the overnight flight", async () => {
    await setup("d1");
    const row = await screen.findByRole("group", { name: "Place to sleep" });
    expect(await within(row).findByRole("link", { name: "Overnight flight LH 720" })).toHaveAttribute("href", `/trips/${T}/bookings/b1`);
    expect(within(row).queryByRole("button", { name: "Add hotel" })).not.toBeInTheDocument();
  });

  it("keeps the lodging prompt on a day without overnight transport", async () => {
    await setup("d3");
    expect((await screen.findAllByRole("button", { name: "Add hotel" })).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: /Departs|Arrives|Overnight/ })).not.toBeInTheDocument();
  });

  it("lists travel days before the stay in the overview", async () => {
    await setup(null);
    const travel = await screen.findByRole("group", { name: "Travel days" });
    expect(within(travel).getByRole("button", { name: "Day 1, no stay" })).toBeInTheDocument();
    expect(within(travel).getByRole("button", { name: "Day 2, no stay" })).toBeInTheDocument();
    expect(within(travel).getByText(/Departs 18:40/)).toBeInTheDocument();
    expect(within(travel).getByText(/Arrives 10:55 \+1/)).toBeInTheDocument();
    const groups = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));
    expect(groups.indexOf("Travel days")).toBeLessThan(groups.indexOf("Stay Beijing"));
  });

  it("lists a travel day between two stays in trip order", async () => {
    await setup(null, "owner", "between");
    await screen.findByRole("group", { name: "Travel days" });
    const groups = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));
    expect(groups.filter((g) => g === "Travel days" || g?.startsWith("Stay "))).toEqual(["Stay Hamburg", "Travel days", "Stay Beijing"]);
  });

  it("lists a travel day after the last stay", async () => {
    await setup(null, "owner", "after");
    await screen.findByRole("group", { name: "Travel days" });
    const groups = screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));
    expect(groups.filter((g) => g === "Travel days" || g?.startsWith("Stay "))).toEqual(["Stay Hamburg", "Stay Beijing", "Travel days"]);
  });
});
