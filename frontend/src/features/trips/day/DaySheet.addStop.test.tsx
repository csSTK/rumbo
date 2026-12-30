import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedDay } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";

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

describe("DaySheet search area", () => {
  const stayBoxes = {
    district: [108.96, 34.215, 108.965, 34.222],
    city: [108.85, 34.18, 109.05, 34.33],
    none: null,
  } as const;

  async function setupStay(box: readonly number[] | null, style: "city_trip" | "road_trip" | "backpacking" = "city_trip") {
    await seedItinerary({ ...trip, travel_style: style }, "owner", [day("d1", 0)], []);
    await db.places.put({ id: "p-stay", version: 1, deleted_at: null, name: "Yanta", longitude: 108.962, latitude: 34.218, country_code: "CN", timezone: "Asia/Shanghai", ...(box ? { bbox: box } : {}) } as never);
    await db.stays.put({ id: "st1", trip_id: T, place_id: "p-stay", position: 0, nights: 1, notes: null, version: 1, deleted_at: null } as never);
    await db.days.update("d1", { stay_id: "st1" });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        urls.push(url);
        if (url.startsWith("/api/places/")) return Promise.resolve(Response.json([found]));
        return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DaySheet tripId={T} days={await readDays(db, T)} selectedId="d1" onSelect={vi.fn()} canEdit role="owner" legs={[]} travelStyle={style} issues={[]} dailyBudget={null} onRetryLegs={vi.fn()} retryingLegs={false} onPoiMarkers={vi.fn()} onChargerMarkers={vi.fn()} onPollMarkers={vi.fn()} expanded />
      </QueryClientProvider>,
    );
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search places" }), "wall");
    const bboxOf = (path: string) => {
      const url = urls.find((u) => u.startsWith(path));
      return url === undefined ? undefined : (new URL(url, "http://x").searchParams.get("bbox")?.split(",").map(Number) ?? null);
    };
    await vi.waitFor(() => expect(bboxOf("/api/places/search")).not.toBeUndefined());
    return bboxOf;
  }

  it("widens a neighbourhood-sized stay box for search and Explore", async () => {
    const bboxOf = await setupStay(stayBoxes.district);
    const [west, south, east, north] = bboxOf("/api/places/search")!;
    expect(east - west).toBeGreaterThan(0.2);
    expect(north - south).toBeGreaterThan(0.17);
    await userEvent.click(screen.getByRole("button", { name: "Museums" }));
    await vi.waitFor(() => expect(bboxOf("/api/places/nearby")).toEqual([west, south, east, north]));
  });

  it("widens a neighbourhood-sized stay box for the lodging picker", async () => {
    const bboxOf = await setupStay(stayBoxes.district);
    await userEvent.click(screen.getAllByRole("button", { name: "Add hotel" })[0]);
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search by name" }), "inn");
    await vi.waitFor(() => expect(bboxOf("/api/places/accommodation")).not.toBeUndefined());
    const [west, south, east, north] = bboxOf("/api/places/accommodation")!;
    expect(east - west).toBeGreaterThan(0.2);
    expect(north - south).toBeGreaterThan(0.17);
  });

  it("keeps a city-sized stay box", async () => {
    const bboxOf = await setupStay(stayBoxes.city);
    expect(bboxOf("/api/places/search")).toEqual(stayBoxes.city);
  });

  it("sends no box when the stay has none", async () => {
    const bboxOf = await setupStay(stayBoxes.none);
    expect(bboxOf("/api/places/search")).toBeNull();
  });

  it.each(["road_trip", "backpacking"] as const)("sends no box on a %s trip", async (style) => {
    const bboxOf = await setupStay(stayBoxes.district, style);
    expect(bboxOf("/api/places/search")).toBeNull();
  });

  it("does not limit Explore to the area when the day's last stop is outside it", async () => {
    await seedItinerary(trip, "owner", [{ ...day("d1", 0), stops: [{ id: "s1", day_id: "d1", position: 0, kind: "sight", planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: "manual", version: 1, place_id: "p-far", place: { id: "p-far", name: "Army", longitude: 109.27, latitude: 34.38, country_code: "CN" } }] } as never], []);
    await db.places.put({ id: "p-stay", version: 1, deleted_at: null, name: "Yanta", longitude: 108.962, latitude: 34.218, country_code: "CN", timezone: "Asia/Shanghai", bbox: stayBoxes.city } as never);
    await db.stays.put({ id: "st1", trip_id: T, place_id: "p-stay", position: 0, nights: 1, notes: null, version: 1, deleted_at: null } as never);
    await db.days.update("d1", { stay_id: "st1" });
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      urls.push(url);
      if (url.startsWith("/api/places/")) return Promise.resolve(Response.json([]));
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DaySheet tripId={T} days={await readDays(db, T)} selectedId="d1" onSelect={vi.fn()} canEdit role="owner" legs={[]} travelStyle="city_trip" issues={[]} dailyBudget={null} onRetryLegs={vi.fn()} retryingLegs={false} onPoiMarkers={vi.fn()} onChargerMarkers={vi.fn()} onPollMarkers={vi.fn()} expanded />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Museums" }));
    await vi.waitFor(() => expect(urls.some((u) => u.startsWith("/api/places/nearby"))).toBe(true));
    expect(urls.find((u) => u.startsWith("/api/places/nearby"))).not.toContain("bbox");
  });
});
