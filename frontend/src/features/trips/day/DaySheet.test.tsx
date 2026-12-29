import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { meQuery } from "../../auth/api";
import { type Member, membersQuery } from "../members/api";
import { useDays } from "../hooks";
import { readDays, readLegs } from "../local";
import { seedItinerary, type SeedDay, type SeedStop } from "../testSeed";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";
import { LOCAL_WRITE_TIMEOUT } from "../../../test/waits";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TRIP_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = {
  id: TRIP_ID,
  title: "Lisbon weekend",
  start_date: null,
  end_date: null,
  travel_style: "city_trip",
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
};

function stop(id: string, name: string, lng: number, lat: number, position: number): SeedStop {
  return {
    id,
    position,
    place_id: `p-${id}`,
    place: { id: `p-${id}`, name, longitude: lng, latitude: lat, country_code: "PT" },
    kind: "sight",
    planned_arrival: null,
    planned_departure: null,
    duration_minutes: null,
    notes: null,
    source: "manual",
    version: 1,
  };
}

function day(id: string, position: number, stops: SeedStop[]): SeedDay {
  return {
    id,
    trip_id: TRIP_ID,
    position,
    title: null,
    notes: null,
    overnight_stop_id: null,
    version: 1,
    stops,
  };
}

let nearby: string[] = [];
let nearbyResults: unknown[] = [];
let searchResults: unknown[] = [];

/** A stay at Porto (nights 3) that holds the given day ids. */
const PORTO = { lng: -8.61, lat: 41.15 };
type BoxArg = [number, number, number, number] | null;
async function seedStay(dayIds: string[], bbox: BoxArg = null) {
  await db.places.put({
    id: "p-porto",
    version: 1,
    deleted_at: null,
    name: "Porto",
    longitude: PORTO.lng,
    latitude: PORTO.lat,
    country_code: "PT",
    timezone: "Europe/Lisbon",
    ...(bbox ? { bbox } : {}),
  });
  await db.stays.put({ id: "st1", trip_id: TRIP_ID, place_id: "p-porto", position: 0, nights: 3, notes: null, version: 1, deleted_at: null });
  for (const id of dayIds) await db.days.update(id, { stay_id: "st1" });
}

/** Stores the trip (optionally with a destination place) and days, then renders the day view on day `d1`. */
async function setup(
  days: SeedDay[],
  destination: { lng: number; lat: number } | null,
  style: "city_trip" | "road_trip" | "backpacking" = "city_trip",
  stayDayIds: string[] | null = null,
  opts: {
    selectedId?: string | null;
    role?: "owner" | "editor" | "viewer";
    destinationBbox?: BoxArg;
    stayBbox?: BoxArg;
    legs?: Record<string, unknown>[];
    startDate?: string | null;
    origin?: boolean;
    vehicle?: string | null;
    openStopRequest?: { stopId: string; nonce: number } | null;
    onOpenStopHandled?: () => void;
    focusRequest?: "day" | "stop" | null;
    onFocusHandled?: () => void;
  } = {},
) {
  const role = opts.role ?? "owner";
  await seedItinerary({ ...trip, ...(opts.startDate !== undefined ? { start_date: opts.startDate } : {}), destination_place_id: destination ? "p-dest" : null, ...(opts.origin ? { origin_place_id: "p-home" } : {}), ...(opts.vehicle !== undefined ? { vehicle_profile: opts.vehicle } : {}) }, role, structuredClone(days), opts.legs ?? []);
  if (opts.origin) {
    await db.places.put({ id: "p-home", version: 1, deleted_at: null, name: "Hamburg", longitude: 10, latitude: 53.55, country_code: "DE", timezone: "Europe/Berlin" });
  }
  if (destination) {
    await db.places.put({
      id: "p-dest",
      version: 1,
      deleted_at: null,
      name: "Lisbon",
      longitude: destination.lng,
      latitude: destination.lat,
      country_code: "PT",
      timezone: "Europe/Lisbon",
      ...(opts.destinationBbox ? { bbox: opts.destinationBbox } : {}),
    });
  }
  if (stayDayIds) await seedStay(stayDayIds, opts.stayBbox ?? null);
  const searches: string[] = [];
  nearby = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("/api/places/search")) {
        searches.push(url);
        return Promise.resolve(Response.json(searchResults));
      }
      if (url.startsWith("/api/places/nearby")) {
        nearby.push(url);
        return Promise.resolve(Response.json(nearbyResults));
      }
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={TRIP_ID}
        days={await readDays(db, TRIP_ID)}
        selectedId={opts.selectedId === undefined ? "d1" : opts.selectedId}
        onSelect={vi.fn()}
        canEdit={role !== "viewer"}
        role={role}
        legs={await readLegs(db, TRIP_ID)}
        travelStyle={style}
        issues={[]}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
        openStopRequest={opts.openStopRequest}
        onOpenStopHandled={opts.onOpenStopHandled}
        focusRequest={opts.focusRequest}
        onFocusHandled={opts.onFocusHandled}
      />
    </QueryClientProvider>,
  );
  return searches;
}

/**
 * Types a query and waits until the latest place search carries the expected `near` bias.
 * The destination loads from the local store after render, so an earlier search may still lack it.
 */
async function expectSearchNear(searches: string[], expected: string | null) {
  await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
  await vi.waitFor(() => {
    expect(searches.length).toBeGreaterThan(0);
    const latest = new URL(searches[searches.length - 1], "http://localhost").searchParams.get("near");
    expect(latest).toBe(expected);
  });
}

describe("DaySheet add-stop search bias", () => {
  it("opens the requested stop's detail", async () => {
    await setup(
      [day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0), stop("s2", "Alfama", -9.13, 38.71, 1)])],
      null,
      "city_trip",
      null,
      { openStopRequest: { stopId: "s2", nonce: 1 } },
    );
    expect(await screen.findByRole("region", { name: "Stop details" })).toBeInTheDocument();
  });

  it("clears a request for a stop that does not exist", async () => {
    const handled = vi.fn();
    await setup([day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0)])], null, "city_trip", null, {
      openStopRequest: { stopId: "gone", nonce: 1 },
      onOpenStopHandled: handled,
    });
    await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("region", { name: "Stop details" })).not.toBeInTheDocument();
  });

  it("moves focus to the day heading when asked after opening a day", async () => {
    const focused = vi.fn();
    await setup([day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0)])], null, "city_trip", null, {
      focusRequest: "day",
      onFocusHandled: focused,
    });
    const heading = await screen.findByRole("heading", { name: "Day 1" });
    await vi.waitFor(() => expect(heading).toHaveFocus());
    expect(focused).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the stop heading when asked after opening a stop", async () => {
    const focused = vi.fn();
    await setup([day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0), stop("s2", "Alfama", -9.13, 38.71, 1)])], null, "city_trip", null, {
      openStopRequest: { stopId: "s2", nonce: 1 },
      focusRequest: "stop",
      onFocusHandled: focused,
    });
    const heading = await screen.findByRole("heading", { name: "Alfama" });
    await vi.waitFor(() => expect(heading).toHaveFocus());
    expect(focused).toHaveBeenCalledTimes(1);
  });

  it("falls back to the day heading when the requested stop does not exist", async () => {
    await setup([day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0)])], null, "city_trip", null, {
      openStopRequest: { stopId: "gone", nonce: 1 },
      focusRequest: "stop",
    });
    const heading = await screen.findByRole("heading", { name: "Day 1" });
    await vi.waitFor(() => expect(heading).toHaveFocus());
  });

  it("biases the search to the trip destination on an empty day", async () => {
    const searches = await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 });
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await expectSearchNear(searches, "-9.14,38.72");
  });

  it("biases the search to the last stop of a day with stops", async () => {
    const searches = await setup(
      [day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0), stop("s2", "Alfama", -9.13, 38.71, 1)])],
      { lng: -9.14, lat: 38.72 },
    );
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await expectSearchNear(searches, "-9.13,38.71");
  });

  it("sends no bias on an empty day without a destination", async () => {
    const searches = await setup([day("d1", 0, [])], null);
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await expectSearchNear(searches, null);
  });

  it("biases an empty day in the Porto stay to Porto, not the trip destination", async () => {
    const searches = await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip", ["d1"]);
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await expectSearchNear(searches, "-8.61,41.15");
  });

  it("biases to the last stop of a day in a stay rather than the stay place", async () => {
    const searches = await setup(
      [day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0)])],
      { lng: -9.14, lat: 38.72 },
      "city_trip",
      ["d1"],
    );
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await expectSearchNear(searches, "-9.2,38.69");
  });
});

const LISBON_BOX: [number, number, number, number] = [-9.23, 38.69, -9.09, 38.8];
const PORTO_BOX: [number, number, number, number] = [-8.7, 41.1, -8.55, 41.19];

function bboxOf(url: string | undefined) {
  return new URL(url ?? "", "http://localhost").searchParams.get("bbox");
}

// Search debounce, result render and Dexie writes are wall-clock bound; allow for a loaded machine.
describe("DaySheet add-stop kind", { timeout: 20000 }, () => {
  it("adds a museum from search as a sight stop", async () => {
    searchResults = [
      { id: "p-mus", name: "Museu Gulbenkian", longitude: -9.15, latitude: 38.74, address: null, country_code: "PT", timezone: "Europe/Lisbon", category: "museum" },
    ];
    try {
      await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip");
      await userEvent.type(await screen.findByRole("searchbox", { name: "Search places" }, { timeout: 5000 }), "mus");
      await userEvent.click(await screen.findByRole("button", { name: "Add Museu Gulbenkian" }, { timeout: 5000 }));
      // Dexie write behind the click; the default 1 s window is too short when the whole suite runs in parallel.
      await vi.waitFor(async () => expect((await db.stops.toArray()).map((s) => [s.place_id, s.kind])).toEqual([["p-mus", "sight"]]), { timeout: 10000 });
    } finally {
      searchResults = [];
    }
  });
});

describe("DaySheet save to wishlist from the day search", { timeout: 20000 }, () => {
  it("says saved the first time and already on the wishlist the second time for the same result", async () => {
    searchResults = [
      { id: "p-mus", name: "Museu Gulbenkian", longitude: -9.15, latitude: 38.74, address: null, country_code: "PT", timezone: "Europe/Lisbon", category: "museum" },
    ];
    try {
      await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip");
      await userEvent.type(await screen.findByRole("searchbox", { name: "Search places" }, { timeout: 5000 }), "mus");
      const save = async () => {
        await userEvent.click(await screen.findByRole("button", { name: "More actions for Museu Gulbenkian" }, { timeout: 5000 }));
        await userEvent.click(screen.getByRole("menuitem", { name: "Save to wishlist" }));
      };
      await save();
      expect(await screen.findByText("Museu Gulbenkian saved to the wishlist.", {}, { timeout: 5000 })).toBeInTheDocument();
      await vi.waitFor(async () => expect(await db.wishlist_items.count()).toBe(1), { timeout: 10000 });
      await save();
      expect(await screen.findByText("Museu Gulbenkian is already on the wishlist.", {}, { timeout: 5000 })).toBeInTheDocument();
      expect(screen.queryByText("Museu Gulbenkian saved to the wishlist.")).not.toBeInTheDocument();
      expect(await db.wishlist_items.count()).toBe(1);
    } finally {
      searchResults = [];
    }
  });
});

describe("DaySheet add-stop search scope", { timeout: 20000 }, () => {
  it.each(["city_trip", "road_trip"] as const)("does not restrict the add-stop search to settlements on a %s", async (style) => {
    const searches = await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, style);
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => expect(searches.length).toBeGreaterThan(0));
    expect(searches.some((u) => u.includes("scope"))).toBe(false);
  });
});

describe("DaySheet area bbox for search and Explore", { timeout: 20000 }, () => {
  // The first search carries the box; with no find in it a second one runs without it.
  it("sends the destination bbox with the search on an empty day", async () => {
    const searches = await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip", null, {
      destinationBbox: LISBON_BOX,
    });
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => expect(bboxOf(searches[0])).toBe("-9.23,38.69,-9.09,38.8"));
  });

  it("uses the stay bbox, not the destination bbox, in a stay", async () => {
    const searches = await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip", ["d1"], {
      destinationBbox: LISBON_BOX,
      stayBbox: PORTO_BOX,
    });
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => expect(bboxOf(searches[0])).toBe("-8.7,41.1,-8.55,41.19"));
  });

  it("keeps the last stop as the point but takes the stay bbox when the stop has none", async () => {
    const searches = await setup(
      [day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0)])],
      { lng: -9.14, lat: 38.72 },
      "city_trip",
      ["d1"],
      { stayBbox: PORTO_BOX },
    );
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => {
      const u = new URL(searches[0] ?? "", "http://localhost");
      expect(u.searchParams.get("near")).toBe("-9.2,38.69");
      expect(u.searchParams.get("bbox")).toBe("-8.7,41.1,-8.55,41.19");
    });
  });

  it("sends the stay bbox, never the last stop's own box, after adding a stop with a bbox", async () => {
    const museum = stop("s1", "Museum", -8.6, 41.15, 0);
    Object.assign(museum.place, { bbox: [-8.601, 41.149, -8.599, 41.151] });
    const searches = await setup([day("d1", 0, [museum])], { lng: -9.14, lat: 38.72 }, "city_trip", ["d1"], {
      destinationBbox: LISBON_BOX,
      stayBbox: PORTO_BOX,
    });
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => {
      const u = new URL(searches[0] ?? "", "http://localhost");
      expect(u.searchParams.get("near")).toBe("-8.6,41.15");
      expect(u.searchParams.get("bbox")).toBe("-8.7,41.1,-8.55,41.19");
    });
  });

  it("sends the destination bbox, not the last stop's, when the day has no stay", async () => {
    const museum = stop("s1", "Museum", -9.15, 38.72, 0);
    Object.assign(museum.place, { bbox: [-9.151, 38.719, -9.149, 38.721] });
    const searches = await setup([day("d1", 0, [museum])], { lng: -9.14, lat: 38.72 }, "city_trip", null, {
      destinationBbox: LISBON_BOX,
    });
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => expect(bboxOf(searches[0])).toBe("-9.23,38.69,-9.09,38.8"));
  });

  it("sends the anchor bbox with Explore nearby", async () => {
    await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip", null, { destinationBbox: LISBON_BOX });
    await userEvent.click(await screen.findByRole("button", { name: "Museums" }));
    await vi.waitFor(() => expect(bboxOf(nearby[0])).toBe("-9.23,38.69,-9.09,38.8"));
  });

  it("sends no bbox on a road trip even when the stay and destination have one", async () => {
    const searches = await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "road_trip", ["d1"], {
      destinationBbox: LISBON_BOX,
      stayBbox: PORTO_BOX,
    });
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => expect(searches.length).toBeGreaterThan(0));
    expect(searches[searches.length - 1]).not.toContain("bbox");
  });

  it("sends no bbox parameter when no anchor has one", async () => {
    const searches = await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 });
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search places" }), "ca");
    await vi.waitFor(() => expect(searches.length).toBeGreaterThan(0));
    expect(searches[searches.length - 1]).not.toContain("bbox");
  });
});

describe("DaySheet place discovery", () => {
  it("offers Explore nearby with the city chips on a city trip", async () => {
    await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 });
    expect(await screen.findByRole("heading", { name: "Explore nearby" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Museums" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Campsites" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Find along the way" })).not.toBeInTheDocument();
  });

  it("anchors Explore nearby to the last stop of the day", async () => {
    await setup([day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0)])], { lng: -9.14, lat: 38.72 });
    await userEvent.click(await screen.findByRole("button", { name: "Museums" }));
    await vi.waitFor(() => expect(nearby).toContain("/api/places/nearby?near=-9.2%2C38.69&category=museum&radius_km=1.5"));
  });

  it("anchors Explore nearby to the stay place on an empty day in a stay", async () => {
    await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip", ["d1"]);
    await userEvent.click(await screen.findByRole("button", { name: "Museums" }));
    await vi.waitFor(() => expect(nearby).toContain("/api/places/nearby?near=-8.61%2C41.15&category=museum&radius_km=1.5"));
  });

  it("keeps Find along the way on a road trip", async () => {
    await setup([day("d1", 0, [])], null, "road_trip");
    expect(await screen.findByRole("heading", { name: "Find along the way" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Explore nearby" })).not.toBeInTheDocument();
  });
});

describe("DaySheet private notes", () => {
  it("offers a private note on the day and saves it for that day", async () => {
    await setup([day("d1", 0, [])], null);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "My private note" }), "Book the early ferry");
    await userEvent.tab();
    await vi.waitFor(async () =>
      expect((await db.private_notes.toArray()).map((n) => [n.trip_id, n.day_id, n.text])).toEqual([
        [TRIP_ID, "d1", "Book the early ferry"],
      ]),
    );
    expect(screen.getByText("Only you can see this")).toBeInTheDocument();
  });

  it("offers a private note on the trip overview and saves it for the trip", async () => {
    await setup([day("d1", 0, [])], null, "city_trip", null, { selectedId: null });
    await userEvent.type(await screen.findByRole("textbox", { name: "My private note" }), "Surprise for Sam");
    await userEvent.tab();
    await vi.waitFor(async () => {
      const rows = await db.private_notes.toArray();
      expect(rows.map((n) => [n.trip_id, n.day_id ?? null, n.stop_id ?? null, n.text])).toEqual([
        [TRIP_ID, null, null, "Surprise for Sam"],
      ]);
    });
  });

  it("offers a private note in the stop detail and saves it for that stop", async () => {
    await setup([day("d1", 0, [stop("s1", "Belem", -9.2, 38.69, 0)])], null);
    await userEvent.click(await screen.findByRole("button", { name: "Details for Belem" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "My private note" }), "Try the pasteis");
    await userEvent.tab();
    await vi.waitFor(async () =>
      expect((await db.private_notes.toArray()).map((n) => [n.stop_id, n.day_id ?? null, n.text])).toEqual([
        ["s1", null, "Try the pasteis"],
      ]),
    );
  });

  it("lets a viewer write their own private note", async () => {
    await setup([day("d1", 0, [])], null, "city_trip", null, { role: "viewer" });
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    expect(await screen.findByRole("textbox", { name: "My private note" })).toBeEnabled();
  });
});

describe("DaySheet participants", () => {
  async function renderSheet(members: Member[]) {
    await seedItinerary(trip, "owner", structuredClone([day("d1", 0, [])]));
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "nf", message: "no" }, { status: 404 }))));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(meQuery.queryKey, { id: "u1", email: "a@x.de", display_name: "Ada", home_currency: "EUR", locale: "en", theme: "system" });
    client.setQueryData(membersQuery(TRIP_ID).queryKey, members);
    render(
      <QueryClientProvider client={client}>
        <DaySheet
          tripId={TRIP_ID}
          days={await readDays(db, TRIP_ID)}
          selectedId="d1"
          onSelect={vi.fn()}
          canEdit
          role="owner"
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

  it("shows the participants row for a group trip and hides it for one member", async () => {
    await renderSheet([
      { user_id: "u1", email: "a@x.de", display_name: "Ada", role: "owner" },
      { user_id: "u2", email: "b@x.de", display_name: "Bo", role: "editor" },
    ]);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
        expect(await screen.findByRole("group", { name: "Who joins this day" })).toBeInTheDocument();
    cleanup();
    await renderSheet([{ user_id: "u1", email: "a@x.de", display_name: "Ada", role: "owner" }]);
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Who joins this day" })).not.toBeInTheDocument();
  });
});

describe("DaySheet itinerary", () => {
  it("renders no day pills: the days are rows under their stay, with Add day", async () => {
    await setup([day("d1", 0, []), day("d2", 1, [])], null, "city_trip", ["d1", "d2"], { selectedId: null });
    const stay = await screen.findByRole("group", { name: "Stay Porto" });
    expect(screen.queryByRole("group", { name: "Days" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Trip" })).not.toBeInTheDocument();
    // The wrapper reads the stays with its own query: wait until it has unfolded the only city (TripPage has one query).
    await within(stay).findByRole("button", { name: "Day 1" });
    expect(within(stay).getByRole("button", { name: "Day 1" })).toHaveAttribute("aria-expanded", "false");
    expect(within(stay).getByRole("button", { name: "Day 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add day" })).toBeInTheDocument();
  });

  it("renders no empty Days group for a viewer in the stays overview", async () => {
    await setup([day("d1", 0, []), day("d2", 1, [])], null, "city_trip", ["d1", "d2"], { selectedId: null, role: "viewer" });
    expect(await screen.findByRole("group", { name: "Stay Porto" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Days" })).not.toBeInTheDocument();
  });

  it("lists the days of a trip without stays under Other days with the set-up prompt", async () => {
    await setup([day("d1", 0, []), day("d2", 1, [])], null, "city_trip", null, { selectedId: null });
    const other = await screen.findByRole("group", { name: "Other days" });
    expect(within(other).getByRole("button", { name: "Day 1" })).toBeInTheDocument();
    expect(within(other).getByRole("button", { name: "Day 2" })).toBeInTheDocument();
    expect(screen.getByText("Set up your route")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /^Stay / })).not.toBeInTheDocument();
  });

  it("orders the readiness line, the stay header, its day rows and the next stay", async () => {
    await setup([day("d1", 0, []), day("d2", 1, []), day("d3", 2, [])], null, "city_trip", ["d1", "d2"], { selectedId: null });
    const stay = await screen.findByRole("group", { name: "Stay Porto" });
    const readiness = screen.getByText(/planned$/);
    const dayTwo = await screen.findByRole("button", { name: "Day 2" });
    const dayThree = screen.getByRole("button", { name: "Day 3, no stay" });
    const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(readiness, stay)).toBe(true);
    expect(stay.contains(dayTwo)).toBe(true);
    expect(follows(stay, dayThree)).toBe(true);
  });

  it("opens exactly the selected day in place under its row", async () => {
    await setup([day("d1", 0, []), day("d2", 1, [])], null, "city_trip", ["d1", "d2"], { selectedId: "d2" });
    const row = await screen.findByRole("button", { name: "Day 2" });
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Day 1" })).toHaveAttribute("aria-expanded", "false");
    expect(row.closest("li")).toContainElement(await screen.findByRole("searchbox", { name: "Search places" }));
  });

  it("gives viewers no Ideas chip and no stay or lodging controls", async () => {
    await setup([day("d1", 0, [])], null, "city_trip", ["d1"], { selectedId: null, role: "viewer" });
    const stay = await screen.findByRole("group", { name: "Stay Porto" });
    const empty = within(stay).getByRole("button", { name: "Day 1" });
    expect(empty).toBeInTheDocument();
    expect(within(empty).queryByText("Ideas")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(?:More|Fewer) nights in .+$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add hotel" })).not.toBeInTheDocument();
  });

  it("shows an Ideas chip on an empty day to editors only", async () => {
    await setup([day("d1", 0, []), day("d2", 1, [stop("s1", "Alfama", -9.1, 38.7, 0)])], null, "city_trip", ["d1", "d2"], { selectedId: null });
    const empty = await screen.findByRole("button", { name: "Day 1" });
    expect(within(empty).getByText("Ideas")).toBeInTheDocument();
    expect(within(screen.getByRole("button", { name: "Day 2" })).queryByText("Ideas")).not.toBeInTheDocument();
  });
});

describe("DaySheet leg connectors", () => {
  const walk = (from: string, to: string, duration_s: number) => ({
    from_stop_id: from, to_stop_id: to, status: "computed", mode: "walk",
    distance_m: 900, duration_s, geometry: null, toll_countries: [],
  });
  const three = () => [day("d1", 0, [stop("a", "Alfama", -9.13, 38.71, 0), stop("b", "Belem", -9.2, 38.69, 1), stop("c", "Chiado", -9.14, 38.7, 2)])];

  it("shows one connector per consecutive stop pair with walking time and a transit link on a city trip", async () => {
    await setup(three(), null, "city_trip", null, { legs: [walk("a", "b", 600), walk("b", "c", 1500)] });
    const links = await screen.findAllByRole("link", { name: /Take transit/ });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute(
      "href",
      "https://www.google.com/maps/dir/?api=1&origin=38.71%2C-9.13&destination=38.69%2C-9.2&travelmode=transit",
    );
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    const connectors = screen.getAllByTestId("leg-connector");
    expect(connectors[0]).toHaveTextContent("10 min");
    expect(connectors[1]).toHaveTextContent("25 min");
  });

  it("says the walking time is unknown when the leg is not computed", async () => {
    await setup(three(), null, "city_trip", null, { legs: [] });
    expect((await screen.findAllByTestId("leg-connector"))[0]).toHaveTextContent("Walking time unknown");
  });

  it("also shows the link to a viewer", async () => {
    await setup(three(), null, "city_trip", null, { role: "viewer" });
    expect(await screen.findAllByRole("link", { name: /Take transit/ })).toHaveLength(2);
  });

  it("shows no connector on a road trip", async () => {
    await setup(three(), null, "road_trip");
    await screen.findByText("Chiado");
    expect(screen.queryByTestId("leg-connector")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Take transit/ })).not.toBeInTheDocument();
  });

  it("shows no connector on a backpacking trip", async () => {
    await setup(three(), null, "backpacking");
    await screen.findByText("Chiado");
    expect(screen.queryByTestId("leg-connector")).not.toBeInTheDocument();
  });

  it("gives a stop without coordinates no transit link", async () => {
    const days = three();
    days[0].stops[1].place.latitude = NaN;
    await setup(days, null, "city_trip");
    await screen.findAllByTestId("leg-connector");
    expect(screen.queryByRole("link", { name: /Take transit/ })).not.toBeInTheDocument();
  });
});

describe("DaySheet save to wishlist", () => {
  const museum = {
    id: "poi-1", name: "Gulbenkian", longitude: -9.15, latitude: 38.73, address: "Av. de Berna", country_code: "PT",
    timezone: "Europe/Lisbon", category: "museum", opening_hours: null, details: {},
  };

  it("saves an Explore result to the wishlist as a synced item", async () => {
    nearbyResults = [museum];
    await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 });
    await userEvent.click(await screen.findByRole("button", { name: "Museums" }));
    await userEvent.click(await screen.findByRole("button", { name: "More actions for Gulbenkian" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Save to wishlist" }));
    await vi.waitFor(async () => {
      const items = await db.wishlist_items.toArray();
      expect(items.map((i) => [i.trip_id, i.place_id])).toEqual([[TRIP_ID, "poi-1"]]);
    });
    expect(await screen.findByText(/Gulbenkian saved to the wishlist/)).toHaveAttribute("role", "status");
    nearbyResults = [];
  });

  it("offers no save button to viewers", async () => {
    nearbyResults = [museum];
    await setup([day("d1", 0, [])], { lng: -9.14, lat: 38.72 }, "city_trip", null, { role: "viewer" });
    await userEvent.click(await screen.findByRole("button", { name: "Museums" }));
    expect(await screen.findByText("Gulbenkian")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Save (.+ )?to wishlist$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "More actions for Gulbenkian" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Save to wishlist" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Add to vote" })).toBeNull();
    nearbyResults = [];
  });
});

type SheetDays = Parameters<typeof DaySheet>[0]["days"];
type SheetLegs = Parameters<typeof DaySheet>[0]["legs"];

/** Renders the day view with the selection in state, so a day pill click really changes the selected day. */
function SelectableSheet({ days, legs }: { days: SheetDays; legs: SheetLegs }) {
  const [selectedId, setSelectedId] = useState<string | null>("d1");
  // Live days, as on the trip page, so a day added with Add day shows up.
  const live = useDays(TRIP_ID);
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DaySheet
        tripId={TRIP_ID}
        days={live ?? days}
        selectedId={selectedId}
        onSelect={setSelectedId}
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
      />
    </QueryClientProvider>
  );
}

async function renderTwoDays() {
  await seedItinerary({ ...trip, destination_place_id: null }, "owner", [day("d1", 0, []), day("d2", 1, [])], []);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }))));
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
  render(<SelectableSheet days={await readDays(db, TRIP_ID)} legs={await readLegs(db, TRIP_ID)} />);
  return scrollIntoView;
}

describe("DaySheet scroll on day change", () => {
  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("scrolls the opened day's row to the top of the sheet, and closed rows not at all", async () => {
    const scrollIntoView = await renderTwoDays();
    // The list renders once the local store has loaded the stays; its Other days group is that settled state.
    await screen.findByRole("group", { name: "Other days" });
    scrollIntoView.mockClear();

    await userEvent.click(screen.getByRole("button", { name: "Day 2" }));

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByRole("button", { name: "Day 2" }).closest("li"));
  });

  it("scrolls a day created with Add day into view once", async () => {
    const scrollIntoView = await renderTwoDays();
    await screen.findByRole("group", { name: "Other days" });
    scrollIntoView.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Add day" }));
    const row = (await screen.findByRole("button", { name: "Day 3" })).closest("li");
    await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
    expect(scrollIntoView.mock.contexts[0]).toBe(row);
    expect(screen.getByRole("button", { name: "Day 3" })).toHaveAttribute("aria-expanded", "true");
  });

  it("closes the open day when its row is tapped again", async () => {
    await renderTwoDays();
    await userEvent.click(await screen.findByRole("button", { name: "Day 2" }));
    expect(screen.getByRole("button", { name: "Day 2" })).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(screen.getByRole("button", { name: "Day 2" }));
    expect(screen.getByRole("button", { name: "Day 2" })).toHaveAttribute("aria-expanded", "false");
  });
});

describe("DaySheet driving leg rows", () => {
  const drive = (from: string, to: string) => ({
    from_stop_id: from, to_stop_id: to, status: "computed", mode: "driving-car",
    distance_m: 50000, duration_s: 3000, geometry: null, toll_countries: [],
  });
  const three = () => [day("d1", 0, [stop("a", "Alfama", -9.13, 38.71, 0), stop("b", "Belem", -9.2, 38.69, 1), stop("c", "Chiado", -9.14, 38.7, 2)])];

  it("renders a driving row between road-trip stops and no walking connector", async () => {
    await setup(three(), null, "road_trip", null, { legs: [drive("a", "b"), drive("b", "c")] });
    expect(await screen.findAllByTestId("drive-leg")).toHaveLength(2);
    expect(screen.queryByTestId("leg-connector")).not.toBeInTheDocument();
  });

  it("renders no driving row on a city day", async () => {
    await setup(three(), null, "city_trip", null, { legs: [drive("a", "b")] });
    await screen.findAllByTestId("leg-connector");
    expect(screen.queryByTestId("drive-leg")).not.toBeInTheDocument();
  });

  const uncomputed = (from: string, to: string) => ({
    from_stop_id: from, to_stop_id: to, status: "uncomputed", mode: null,
    distance_m: null, duration_s: null, geometry: null, toll_countries: [], has_ferry: true,
  });

  it("hides the row of an uncomputed leg on a road trip without a vehicle", async () => {
    await setup(three(), null, "road_trip", null, { vehicle: null, legs: [uncomputed("a", "b"), uncomputed("b", "c")] });
    await screen.findByText("Alfama");
    expect(screen.queryByTestId("drive-leg")).not.toBeInTheDocument();
    expect(screen.queryByText("Drive time unknown")).not.toBeInTheDocument();
  });

  it("keeps the 'Drive time unknown' row of an uncomputed leg on a road trip with a vehicle", async () => {
    await setup(three(), null, "road_trip", null, { vehicle: "driving-car", legs: [uncomputed("a", "b"), uncomputed("b", "c")] });
    expect(await screen.findAllByText("Drive time unknown")).toHaveLength(2);
  });

  it("shows the driving row to a viewer too", async () => {
    await setup(three(), null, "road_trip", null, { role: "viewer", legs: [drive("a", "b"), drive("b", "c")] });
    expect(await screen.findAllByTestId("drive-leg")).toHaveLength(2);
  });
});

describe("DaySheet origin leg badges", () => {
  const originLeg = (end: "start" | "end", extra: Record<string, unknown>) => ({
    from_stop_id: end === "start" ? null : "b",
    to_stop_id: end === "start" ? "a" : null,
    origin_end: end,
    mode: "driving-car", distance_m: 90000, duration_s: 3600, geometry: null, toll_countries: [],
    ...extra,
  });
  const two = () => [day("d1", 0, [stop("a", "Alfama", -9.13, 38.71, 0), stop("b", "Belem", -9.2, 38.69, 1)])];
  const readBadges = async (name: string) => within(await screen.findByRole("group", { name })).queryAllByTestId("leg-badge").map((b) => b.textContent);
  // The Start/Back rows render before the legs come out of the local store (a live query), so a row
  // that should show badges is awaited until it does; reading once could see the row without them.
  const badges = async (name: string, expected?: string[]) => {
    if (!expected?.length) return readBadges(name);
    await vi.waitFor(async () => expect(await readBadges(name)).toEqual(expected), { timeout: LOCAL_WRITE_TIMEOUT });
    return expected;
  };

  it("shows unpaved km and Ferry on the Start row for an origin leg out", async () => {
    await setup(two(), null, "road_trip", null, { origin: true, legs: [originLeg("start", { unpaved_m: 2400, has_ferry: true })] });
    expect(await badges("Start: Hamburg", ["2.4 km unpaved", "Ferry"])).toEqual(["2.4 km unpaved", "Ferry"]);
    expect(await badges("Back to Hamburg")).toEqual([]);
  }, LOCAL_WRITE_TIMEOUT * 4);

  it("shows unpaved km and Ferry on the Back row for an origin leg home", async () => {
    await setup(two(), null, "road_trip", null, { origin: true, legs: [originLeg("end", { unpaved_m: 1500, has_ferry: true })] });
    expect(await badges("Back to Hamburg", ["1.5 km unpaved", "Ferry"])).toEqual(["1.5 km unpaved", "Ferry"]);
    expect(await badges("Start: Hamburg")).toEqual([]);
  }, LOCAL_WRITE_TIMEOUT * 4);

  it("shows nothing for null, short or ferry-free origin legs", async () => {
    await setup(two(), null, "road_trip", null, {
      origin: true,
      legs: [originLeg("start", { unpaved_m: 800, has_ferry: false }), originLeg("end", { unpaved_m: null, has_ferry: null })],
    });
    expect(await badges("Start: Hamburg")).toEqual([]);
    expect(await badges("Back to Hamburg")).toEqual([]);
  });
});

describe("DaySheet sunrise and sunset line", () => {
  const LISBON = { lng: -9.14, lat: 38.72 };
  const TROMSO = { lng: 18.96, lat: 69.65 };

  it("shows the sun line in the destination's zone, not the runner's", async () => {
    await setup([day("d1", 0, [])], LISBON, "city_trip", null, { startDate: "2027-06-01" });
    expect(await screen.findByText("Sunrise 06:14 AM · Sunset 08:55 PM")).toBeInTheDocument();
  });

  it("says the sun does not set at Tromso in June", async () => {
    await setup([day("d1", 0, [])], TROMSO, "city_trip", null, { startDate: "2027-06-21" });
    expect(await screen.findByText("Sun doesn't set")).toBeInTheDocument();
  });

  it("says the sun does not rise at Tromso in December", async () => {
    await setup([day("d1", 0, [])], TROMSO, "city_trip", null, { startDate: "2027-12-21" });
    expect(await screen.findByText("Sun doesn't rise")).toBeInTheDocument();
  });

  it("shows no sun line for a trip without a start date", async () => {
    await setup([day("d1", 0, [])], LISBON);
    expect(await screen.findByRole("searchbox", { name: "Search places" })).toBeInTheDocument();
    expect(screen.queryByText(/Sunrise|Sun doesn't/)).not.toBeInTheDocument();
  });

  it("shows no sun line in the trip overview", async () => {
    await setup([day("d1", 0, [])], LISBON, "city_trip", null, { startDate: "2027-06-01", selectedId: null });
    await screen.findByText("Pick a day to see and plan its stops.");
    expect(screen.queryByText(/Sunrise/)).not.toBeInTheDocument();
  });
});
