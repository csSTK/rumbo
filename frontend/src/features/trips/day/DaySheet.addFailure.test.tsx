import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedDay } from "../testSeed";
import { DaySheet } from "./DaySheet";

// Only the named writes fail here; every other local write runs for real.
const refuse = vi.hoisted(() => ({ adds: false, titles: false }));
vi.mock("../local", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../local")>();
  return {
    ...actual,
    writeAddStop: (...args: Parameters<typeof actual.writeAddStop>) =>
      refuse.adds ? Promise.reject(new Error("quota exceeded")) : actual.writeAddStop(...args),
    writeSetDayTitle: (...args: Parameters<typeof actual.writeSetDayTitle>) =>
      refuse.titles ? Promise.reject(new Error("quota exceeded")) : actual.writeSetDayTitle(...args),
  };
});

afterEach(() => {
  cleanup();
  refuse.adds = false;
  refuse.titles = false;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = { id: T, title: "Trip", start_date: null, end_date: null, travel_style: "city_trip", version: 1, created_at: NOW, updated_at: NOW };
const day = (id: string, position: number): SeedDay => ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [] });
const found = { id: "pl1", name: "Camping Alfa", longitude: -9, latitude: 38, address: "Rua 1", country_code: "PT", timezone: null, category: null };
const SAVE_FAILED = "Could not save that change on this device. Try again.";

async function renderSheet() {
  await seedItinerary(trip, "owner", [day("d1", 0)], []);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("/api/places/search")) return Promise.resolve(Response.json([found]));
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const legs = await readLegs(db, T);
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={await readDays(db, T)}
        selectedId="d1"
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
    </QueryClientProvider>,
  );
}

// Alerts carrying the save-failed text; waits until at least one is shown.
async function failedAlerts() {
  const count = () => screen.queryAllByRole("alert").filter((el) => el.textContent === SAVE_FAILED);
  await vi.waitFor(() => expect(count().length).toBeGreaterThan(0));
  return count();
}

describe("DaySheet failed add", () => {
  it("announces a refused add as one alert, not two", async () => {
    await renderSheet();
    refuse.adds = true;
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search places" }), "camp");
    await userEvent.click(await screen.findByRole("button", { name: "Add Camping Alfa" }));
    expect(await failedAlerts()).toHaveLength(1);
  });

  it("refused add, then typing a new search: no alert remains", async () => {
    await renderSheet();
    refuse.adds = true;
    const box = await screen.findByRole("searchbox", { name: "Search places" });
    await userEvent.type(box, "camp");
    await userEvent.click(await screen.findByRole("button", { name: "Add Camping Alfa" }));
    expect(await failedAlerts()).toHaveLength(1);
    await userEvent.type(box, " alfa");
    expect(screen.queryAllByRole("alert").filter((el) => el.textContent === SAVE_FAILED)).toHaveLength(0);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });
});

describe("DaySheet failed edit", () => {
  it("announces a refused rename as one alert", async () => {
    await renderSheet();
    refuse.titles = true;
    await userEvent.click(await screen.findByRole("button", { name: "Rename Day 1" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Day title" }), "Wine day{Enter}");
    expect(await failedAlerts()).toHaveLength(1);
  });
});
