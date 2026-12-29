import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays } from "../local";
import { seedItinerary, type SeedDay } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";

const online = vi.hoisted(() => ({ value: true }));
vi.mock("../../../shared/offline/useOnlineStatus", () => ({ useOnlineStatus: () => online.value }));

afterEach(() => {
  cleanup();
  online.value = true;
  vi.unstubAllGlobals();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = {
  id: T, title: "Portugal", start_date: null, end_date: null, travel_style: "city_trip", vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
};
const day = (id: string, position: number, title: string | null): SeedDay =>
  ({ id, trip_id: T, position, title, notes: null, overnight_stop_id: null, version: 1, stops: [] }) as SeedDay;

async function setup(role: "owner" | "editor" | "viewer", selectedId: string | null = "d1", secondTitle: string | null = null) {
  await seedItinerary(trip, role, [day("d1", 0, "Arrive in Porto"), day("d2", 1, secondTitle)]);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }))));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T} days={await readDays(db, T)} selectedId={selectedId} onSelect={vi.fn()} canEdit={role !== "viewer"} role={role}
        legs={[]} travelStyle="city_trip" issues={[]} dailyBudget={null} onRetryLegs={vi.fn()} retryingLegs={false}
        onPoiMarkers={vi.fn()} onChargerMarkers={vi.fn()} onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("day title in the day view", () => {
  it("shows the title of the open day", async () => {
    await setup("owner");
    expect(await screen.findByRole("heading", { name: "Arrive in Porto" })).toBeInTheDocument();
  });

  it("shows Day N for a day without a title", async () => {
    await setup("owner", "d2");
    expect(await screen.findByRole("heading", { name: "Day 2" })).toBeInTheDocument();
  });

  it("shows a title written by the assistant after sync (seeded store)", async () => {
    await setup("owner", "d2", "Lazy beach day");
    expect(await screen.findByRole("heading", { name: "Lazy beach day" })).toBeInTheDocument();
  });

  it("lets an editor rename the day and queues the day update", async () => {
    await setup("editor");
    await userEvent.click(await screen.findByRole("button", { name: "Rename Day 1" }));
    const input = screen.getByRole("textbox", { name: "Day title" });
    await userEvent.clear(input);
    await userEvent.type(input, "Wine day{Enter}");
    await vi.waitFor(async () => expect((await db.outbox.get("days:d1"))?.data).toMatchObject({ title: "Wine day" }));
    expect((await db.days.get("d1"))?.title).toBe("Wine day");
  });

  it("renames while offline", async () => {
    online.value = false;
    await setup("owner");
    await userEvent.click(await screen.findByRole("button", { name: "Rename Day 1" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Day title" }), "!{Enter}");
    await vi.waitFor(async () => expect((await db.outbox.get("days:d1"))?.data).toMatchObject({ title: "Arrive in Porto!" }));
  });

  it("names a titled day by its title in the delete dialog", async () => {
    await setup("owner");
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(await screen.findByRole("button", { name: "Delete day" }));
    expect(await screen.findByRole("alertdialog", { name: "Delete “Arrive in Porto”?" })).toBeInTheDocument();
  });

  it("names an untitled day Day N in the delete dialog", async () => {
    await setup("owner", "d2");
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.click(await screen.findByRole("button", { name: "Delete day" }));
    expect(await screen.findByRole("alertdialog", { name: "Delete Day 2?" })).toBeInTheDocument();
  });

  it("gives viewers no rename control", async () => {
    await setup("viewer");
    expect(await screen.findByRole("heading", { name: "Arrive in Porto" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Rename/ })).not.toBeInTheDocument();
  });
});
