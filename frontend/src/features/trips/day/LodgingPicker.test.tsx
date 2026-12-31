import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import type { Issue } from "../api";
import { readDays, readLodgings } from "../local";
import { seedItinerary, type SeedDay } from "../testSeed";
import { renderWithI18n } from "../../../test/renderWithI18n";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";
import { LodgingPicker } from "./LodgingPicker";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = {
  id: T,
  title: "Portugal",
  start_date: "2026-12-01",
  end_date: "2026-12-04",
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

const day = (id: string, position: number, stay: string | null, lodging: string | null = null): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, stay_id: stay, lodging_id: lodging, version: 1, stops: [] }) as SeedDay;

const place = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, version: 1, deleted_at: null, name, longitude: -9.14, latitude: 38.72, address: null, country_code: "PT", timezone: null, category: "city", ...extra,
});

const HOTEL = { id: "p-hotel", name: "Hotel Alfama", longitude: -9.13, latitude: 38.71, address: "Rua 1, Lisbon", country_code: "PT", timezone: null, category: "hotel", kind: "hotel" };
const HOSTEL = { ...HOTEL, id: "p-hostel", name: "Sunny Hostel", kind: "hostel" };

interface Opts {
  role?: "owner" | "editor" | "viewer";
  style?: "city_trip" | "road_trip";
  issues?: Issue[];
  selectedId?: string | null;
  /** d1 and d2 sleep at "Old Hotel" (lodging L1). */
  lodged?: boolean;
  /** d1 points at a lodging that is not on this device (or not loaded yet). */
  orphan?: boolean;
  /** Extra booking rows (type, provider) on the trip. */
  bookings?: { id: string; type: string; provider: string }[];
  /** L1 is linked to this booking id. */
  linked?: string;
}

/** Lisbon stay (d1-d3, bbox), d4 outside any stay. */
async function setup(opts: Opts = {}) {
  const role = opts.role ?? "owner";
  const style = opts.style ?? "city_trip";
  await seedItinerary({ ...trip, travel_style: style }, role, [
    day("d1", 0, "A", opts.lodged ? "L1" : opts.orphan ? "L9" : null),
    day("d2", 1, "A", opts.lodged ? "L1" : null),
    day("d3", 2, "A"),
    day("d4", 3, null),
  ]);
  await db.places.bulkPut([
    place("p-lisbon", "Lisbon", { bbox: [-9.3, 38.6, -9.0, 38.8] }),
    place("p-old", "Old Hotel"),
  ] as never[]);
  await db.stays.bulkPut([{ id: "A", version: 1, trip_id: T, place_id: "p-lisbon", position: 0, nights: 3, notes: null, deleted_at: null }] as never[]);
  await db.bookings.bulkPut((opts.bookings ?? []).map((b) => ({ ...b, version: 1, deleted_at: null, trip_id: T, starts_at: "2026-12-01T15:00:00Z", ends_at: null })) as never[]);
  if (opts.lodged) {
    await db.lodgings.put({ id: "L1", version: 1, trip_id: T, place_id: "p-old", booking_id: opts.linked ?? null, notes: null, deleted_at: null } as never);
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.startsWith("/api/places/accommodation")) return Promise.resolve(Response.json([HOTEL, HOSTEL, { ...HOTEL, id: "p-addr", name: "Rua 5", kind: "address" }]));
      return Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }));
    }),
  );
  const fetchMock = vi.mocked(fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={T}
        days={await readDays(db, T)}
        selectedId={opts.selectedId ?? null}
        onSelect={vi.fn()}
        canEdit={role !== "viewer"}
        role={role}
        legs={[]}
        travelStyle={style}
        issues={opts.issues ?? []}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return { fetchMock };
}

const stay = () => screen.findByRole("group", { name: "Stay Lisbon" });
const accommodationUrls = (f: ReturnType<typeof vi.fn>) =>
  f.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("/api/places/accommodation"));
const lodgingOf = async () => (await readDays(db, T)).map((d) => d.lodging_id !== null && d.lodging_id !== undefined);
async function search(text = "Alf") {
  const dialog = await screen.findByRole("dialog", { name: "Place to sleep" });
  await userEvent.type(within(dialog).getByRole("searchbox", { name: "Search by name" }), text);
  return dialog;
}

describe("lodging picker entry points", () => {
  it("opens from the stay group on a city trip as Add hotel", async () => {
    await setup();
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    expect(await screen.findByRole("dialog", { name: "Place to sleep" })).toBeInTheDocument();
  });

  it("calls it Add place to sleep on a road trip", async () => {
    await setup({ style: "road_trip" });
    expect(within(await stay()).getByRole("button", { name: "Add place to sleep" })).toBeInTheDocument();
    expect(within(await stay()).queryByRole("button", { name: "Add hotel" })).not.toBeInTheDocument();
  });

  it("opens from the day view row", async () => {
    await setup({ selectedId: "d2" });
    const row = await screen.findByRole("group", { name: "Place to sleep" });
    await userEvent.click(within(row).getByRole("button", { name: "Add hotel" }));
    expect(await screen.findByRole("dialog", { name: "Place to sleep" })).toBeInTheDocument();
  });

  it("opens from the no-place-to-sleep warning", async () => {
    const issue: Issue = { severity: "warning", day_id: "d2", stop_id: null, code: "no_overnight", message: "Day 2 has no place to sleep." };
    await setup({ selectedId: "d2", issues: [issue] });
    await userEvent.click(await screen.findByRole("button", { name: /Day 2 has no place to sleep/ }));
    const region = screen.getByRole("region", { name: "Warning details" });
    await userEvent.click(within(region).getByRole("button", { name: "Add hotel" }));
    expect(await screen.findByRole("dialog", { name: "Place to sleep" })).toBeInTheDocument();
  });

  it("shows viewers the lodgings read-only without any button", async () => {
    await setup({ role: "viewer", lodged: true });
    const g = await stay();
    expect(await within(g).findByText("Old Hotel")).toBeInTheDocument();
    expect(within(g).queryByRole("button", { name: /Add hotel|Change|Remove/ })).not.toBeInTheDocument();
  });

  it("shows a viewer no add button for a day whose lodging is not resolved", async () => {
    await setup({ role: "viewer", orphan: true, selectedId: "d1" });
    await screen.findByRole("button", { name: "Day 1" });
    expect(screen.queryByRole("button", { name: /^(?:Add hotel|Add place to sleep)$/ })).not.toBeInTheDocument();
  });

  it("shows viewers tonight's lodging in the day view without a button", async () => {
    await setup({ role: "viewer", lodged: true, selectedId: "d1" });
    const row = await screen.findByRole("group", { name: "Place to sleep" });
    expect(await within(row).findByText("Old Hotel")).toBeInTheDocument();
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("lodging picker flow", () => {
  it("searches near the stay place with its bbox on a city trip", async () => {
    const { fetchMock } = await setup();
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    await search();
    await vi.waitFor(() => expect(accommodationUrls(fetchMock).length).toBeGreaterThan(0));
    const url = new URL(accommodationUrls(fetchMock)[0], "http://x");
    expect(url.searchParams.get("q")).toBe("Alf");
    expect(url.searchParams.get("near")).toBe("-9.14,38.72");
    expect(url.searchParams.get("bbox")).toBe("-9.3,38.6,-9,38.8");
  });

  it("searches with near only on a road trip", async () => {
    const { fetchMock } = await setup({ style: "road_trip" });
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add place to sleep" }));
    await search();
    await vi.waitFor(() => expect(accommodationUrls(fetchMock).length).toBeGreaterThan(0));
    const url = new URL(accommodationUrls(fetchMock)[0], "http://x");
    expect(url.searchParams.get("near")).toBe("-9.14,38.72");
    expect(url.searchParams.has("bbox")).toBe(false);
  });

  it("lists name, kind and address of each result", async () => {
    await setup();
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    const hotel = await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" });
    expect(hotel).toHaveTextContent("Hotel");
    expect(hotel).toHaveTextContent("Rua 1, Lisbon");
    expect(within(dialog).getByRole("button", { name: "Sunny HostelHostel · Rua 1, Lisbon" })).toHaveTextContent("Hostel");
    expect(within(dialog).getByRole("button", { name: "Rua 5Address · Rua 1, Lisbon" })).toHaveTextContent("Address");
  });

  it("adds a hotel for the days of the stay without a lodging, then nights 1-2 only after changing the range", async () => {
    await setup();
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" }));
    expect(within(dialog).getByRole("combobox", { name: "First night" })).toHaveValue("d1");
    expect(within(dialog).getByRole("combobox", { name: "Last night" })).toHaveValue("d3");
    await userEvent.selectOptions(within(dialog).getByRole("combobox", { name: "Last night" }), "d2");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(async () => expect(await lodgingOf()).toEqual([true, true, false, false]));
    const [l] = await readLodgings(db, T);
    expect(l.place.name).toBe("Hotel Alfama");
    expect(l.days.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(screen.queryByRole("dialog", { name: "Place to sleep" })).not.toBeInTheDocument();
  });

  it("preselects all nights of the stay when opened from a day, with their dates", async () => {
    await setup({ selectedId: "d2" });
    const row = await screen.findByRole("group", { name: "Place to sleep" });
    await userEvent.click(within(row).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" }));
    expect(within(dialog).getByRole("combobox", { name: "First night" })).toHaveValue("d1");
    expect(within(dialog).getByRole("combobox", { name: "Last night" })).toHaveValue("d3");
    await vi.waitFor(() => expect(within(dialog).getAllByRole("option", { name: /Night 1 · .*Dec 1/ }).length).toBeGreaterThan(0));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(async () => expect(await lodgingOf()).toEqual([true, true, true, false]));
  });

  it("does not preselect nights that already have another lodging", async () => {
    await setup({ lodged: true });
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" }));
    expect(within(dialog).getByRole("combobox", { name: "First night" })).toHaveValue("d3");
    expect(within(dialog).getByRole("combobox", { name: "Last night" })).toHaveValue("d3");
    expect(within(dialog).queryByText(/sleeps at/)).not.toBeInTheDocument();
  });

  it("changes the place from the day view row", async () => {
    await setup({ lodged: true, selectedId: "d2" });
    const row = await screen.findByRole("group", { name: "Place to sleep" });
    await userEvent.click(await within(row).findByRole("button", { name: "Change place" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Sunny HostelHostel · Rua 1, Lisbon" }));
    await vi.waitFor(async () => expect((await readLodgings(db, T))[0].place.name).toBe("Sunny Hostel"));
  });

  it("asks first and moves the day only after confirming", async () => {
    await setup({ lodged: true });
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" }));
    // d3 is free; stretch the range back to d2, which sleeps at Old Hotel.
    await userEvent.selectOptions(within(dialog).getByRole("combobox", { name: "First night" }), "d2");
    expect(within(dialog).getByText("Day 2 sleeps at Old Hotel.")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent("Old Hotel");
    expect(await lodgingOf()).toEqual([true, true, false, false]);
    await userEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect((await readLodgings(db, T)).length).toBe(1);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Move nights" }));
    await vi.waitFor(async () => expect((await readLodgings(db, T)).map((l) => [l.place.name, l.days.map((d) => d.id)])).toEqual([
      ["Old Hotel", ["d1"]],
      ["Hotel Alfama", ["d2", "d3"]],
    ]));
  });

  it("disables the search offline and says why", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await setup();
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await screen.findByRole("dialog", { name: "Place to sleep" });
    expect(within(dialog).getByRole("searchbox", { name: "Search by name" })).toBeDisabled();
    expect(within(dialog).getByText("Searching needs a connection.")).toBeInTheDocument();
  });
});

describe("lodgings in the stay group", () => {
  it("lists each lodging with its nights and offers change place, change nights and remove", async () => {
    await setup({ lodged: true });
    const g = await stay();
    expect(await within(g).findByText("Old Hotel")).toBeInTheDocument();
    expect(within(g).getByText("Night 1–2")).toBeInTheDocument();
    expect(within(g).getByRole("button", { name: "Change place of Old Hotel" })).toBeInTheDocument();
    expect(within(g).getByRole("button", { name: "Change nights of Old Hotel" })).toBeInTheDocument();
    expect(within(g).getByRole("button", { name: "Remove Old Hotel" })).toBeInTheDocument();
  });

  it("changes the place", async () => {
    await setup({ lodged: true });
    await userEvent.click(await within(await stay()).findByRole("button", { name: "Change place of Old Hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Sunny HostelHostel · Rua 1, Lisbon" }));
    await vi.waitFor(async () => expect((await readLodgings(db, T)).map((l) => [l.place.name, l.days.length])).toEqual([["Sunny Hostel", 2]]));
  });

  it("changes the nights", async () => {
    await setup({ lodged: true });
    await userEvent.click(await within(await stay()).findByRole("button", { name: "Change nights of Old Hotel" }));
    const dialog = await screen.findByRole("dialog", { name: "Nights" });
    expect(within(dialog).getByRole("combobox", { name: "Last night" })).toHaveValue("d2");
    await userEvent.selectOptions(within(dialog).getByRole("combobox", { name: "Last night" }), "d3");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(async () => expect((await readLodgings(db, T))[0].days.map((d) => d.id)).toEqual(["d1", "d2", "d3"]));
  });

  it("removes the lodging and leaves its days without one", async () => {
    await setup({ lodged: true });
    await userEvent.click(await within(await stay()).findByRole("button", { name: "Remove Old Hotel" }));
    await vi.waitFor(async () => expect(await readLodgings(db, T)).toEqual([]));
    expect(await lodgingOf()).toEqual([false, false, false, false]);
  });
});

describe("lodging picker booking select", () => {
  const BOOKINGS = [
    { id: "b-hotel", type: "accommodation", provider: "Hotel Alfama" },
    { id: "b-camp", type: "campsite", provider: "Camping Sol" },
    { id: "b-train", type: "train", provider: "Renfe" },
  ];

  it("lists only accommodation and campsite bookings", async () => {
    await setup({ bookings: BOOKINGS });
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" }));
    const select = within(dialog).getByRole("combobox", { name: "Booking" });
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "No booking",
      expect.stringContaining("Camping Sol"),
      expect.stringContaining("Hotel Alfama"),
    ]);
    expect(within(select).queryByText(/Renfe/)).not.toBeInTheDocument();
  });

  it("has no select without such a booking", async () => {
    await setup({ bookings: [BOOKINGS[2]] });
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" }));
    expect(within(dialog).queryByRole("combobox", { name: "Booking" })).not.toBeInTheDocument();
  });

  it("links the chosen booking to the new lodging", async () => {
    await setup({ bookings: BOOKINGS });
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" }));
    await userEvent.selectOptions(within(dialog).getByRole("combobox", { name: "Booking" }), "b-camp");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(async () => expect((await readLodgings(db, T))[0]?.booking_id).toBe("b-camp"));
  });

  it("changes the link from the nights dialog and can clear it", async () => {
    await setup({ bookings: BOOKINGS, lodged: true, linked: "b-hotel" });
    await userEvent.click(await within(await stay()).findByRole("button", { name: "Change nights of Old Hotel" }));
    const dialog = await screen.findByRole("dialog", { name: "Nights" });
    const select = within(dialog).getByRole("combobox", { name: "Booking" });
    expect(select).toHaveValue("b-hotel");
    await userEvent.selectOptions(select, "");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(async () => expect((await readLodgings(db, T))[0].booking_id).toBeNull());
  });

  it("shows No booking and clears the dead link on save when the linked booking is gone", async () => {
    await setup({ bookings: BOOKINGS, lodged: true, linked: "b-deleted" });
    await userEvent.click(await within(await stay()).findByRole("button", { name: "Change nights of Old Hotel" }));
    const dialog = await screen.findByRole("dialog", { name: "Nights" });
    expect(within(dialog).getByRole("combobox", { name: "Booking" })).toHaveValue("");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(async () => expect((await readLodgings(db, T))[0].booking_id).toBeNull());
  });
});

describe("lodging picker while bookings are not loaded", () => {
  it("sends no booking change for a valid link on save", async () => {
    const days = ["d1", "d2"].map((id, i) => day(id, i, "A", "L1")) as never[];
    const lodging = { id: "L1", trip_id: T, place_id: "p-old", booking_id: "b-hotel", notes: null, version: 1, place: { id: "p-old", name: "Old Hotel" }, days: [{ id: "d1" }, { id: "d2" }] } as never;
    const onUpdate = vi.fn();
    const client = new QueryClient();
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <LodgingPicker mode="nights" days={days} lodgings={[lodging]} lodging={lodging} anchorDayId="d1" near={null} bbox={null} bookings={undefined} onAdd={vi.fn()} onUpdate={onUpdate} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    expect(onUpdate).toHaveBeenCalledWith("L1", { dayIds: ["d1", "d2"] });
  });
});

describe("lodging picker loading and retry", () => {
  it("shows a spinner while the hotel search runs", async () => {
    const { fetchMock } = await setup();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    expect(await within(dialog).findByText("Loading…")).toBeInTheDocument();
  });

  it("shows an error and searches again on Retry", async () => {
    const { fetchMock } = await setup();
    // Only the first hotel search fails; other requests (the folded trip overview counts its polls) are not the target.
    const normal = fetchMock.getMockImplementation()!;
    let failed = false;
    fetchMock.mockImplementation(((url: string) => {
      if (!failed && url.startsWith("/api/places/accommodation")) {
        failed = true;
        return Promise.resolve(Response.json({ code: "bad_gateway", message: "x" }, { status: 502 }));
      }
      return normal(url);
    }) as never);
    await userEvent.click(within(await stay()).getByRole("button", { name: "Add hotel" }));
    const dialog = await search();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Search failed.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByRole("button", { name: "Hotel AlfamaHotel · Rua 1, Lisbon" })).toBeInTheDocument();
  });
});

describe("lodging picker add mode anchor", () => {
  it("preselects the free run of the stay around the anchor day", async () => {
    const days = [day("d1", 0, "A", "L9"), day("d2", 1, "A"), day("d3", 2, "A")] as never[];
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json([HOTEL]))));
    renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LodgingPicker mode="add" days={days} lodgings={[]} anchorDayId="d2" near={[-9.14, 38.72]} bbox={null} onAdd={vi.fn()} onUpdate={vi.fn()} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    await userEvent.type(screen.getByRole("searchbox", { name: "Search by name" }), "Alf");
    await userEvent.click(await screen.findByRole("button", { name: /Hotel Alfama/ }));
    expect(screen.getByRole("combobox", { name: "First night" })).toHaveValue("d2");
    expect(screen.getByRole("combobox", { name: "Last night" })).toHaveValue("d3");
  });

  it("preselects only the opened day when every night of the stay is already lodged", async () => {
    const days = [day("d1", 0, "A", "L9"), day("d2", 1, "A", "L9"), day("d3", 2, "A", "L9")] as never[];
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json([HOTEL]))));
    renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LodgingPicker mode="add" days={days} lodgings={[]} anchorDayId="d2" near={[-9.14, 38.72]} bbox={null} onAdd={vi.fn()} onUpdate={vi.fn()} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    await userEvent.type(screen.getByRole("searchbox", { name: "Search by name" }), "Alf");
    await userEvent.click(await screen.findByRole("button", { name: /Hotel Alfama/ }));
    expect(screen.getByRole("combobox", { name: "First night" })).toHaveValue("d2");
    expect(screen.getByRole("combobox", { name: "Last night" })).toHaveValue("d2");
  });
});

describe("lodging picker night labels", () => {
  it("labels nights as Night n without trip dates", async () => {
    const days = ["d1", "d2"].map((id, i) => day(id, i, "A")) as never[];
    await seedItinerary({ ...trip, start_date: null, end_date: null }, "owner", days);
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient()}>
        <LodgingPicker mode="nights" days={days} lodgings={[]} lodging={{ id: "L1", trip_id: T, place_id: "p", booking_id: null, notes: null, version: 1, place: { id: "p", name: "Old Hotel" }, days: [{ id: "d1" }] } as never} anchorDayId="d1" near={null} bbox={null} onAdd={vi.fn()} onUpdate={vi.fn()} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    const first = await screen.findByRole("combobox", { name: "First night" });
    // The trip is stored undated, so the labels are the same before and after its query resolves.
    await new Promise((r) => setTimeout(r, 50));
    expect(within(first).getAllByRole("option").map((o) => o.textContent)).toEqual(["Night 1", "Night 2"]);
  });
});

describe("lodging picker search further away", () => {
  const FAR = { ...HOTEL, id: "p-far", name: "Hotel Cascais", longitude: -9.42 };
  const urls = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => new URL(String(c[0]), "http://x"));

  function renderPicker(bbox: [number, number, number, number] | null, reply: (hasBox: boolean) => unknown[]) {
    const fetchMock = vi.fn((url: string) => Promise.resolve(Response.json(reply(new URL(url, "http://x").searchParams.has("bbox")))));
    vi.stubGlobal("fetch", fetchMock);
    renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LodgingPicker mode="add" days={[day("d1", 0, "A")] as never[]} lodgings={[]} anchorDayId="d1" near={[-9.14, 38.72]} bbox={bbox} onAdd={vi.fn()} onUpdate={vi.fn()} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    return fetchMock;
  }

  it("offers Search further away and finds a hotel outside the area", async () => {
    const fetchMock = renderPicker([-9.3, 38.6, -9.0, 38.8], (boxed) => (boxed ? [HOTEL] : [HOTEL, FAR]));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search by name" }), "Hotel");
    await userEvent.click(await screen.findByRole("button", { name: "Search further away" }));
    expect(screen.getByRole("searchbox", { name: "Search by name" })).toHaveFocus();
    expect(await screen.findByRole("button", { name: /Hotel Cascais/ })).toBeInTheDocument();
    expect(urls(fetchMock).some((u) => !u.searchParams.has("bbox"))).toBe(true);
  });

  it("widens by itself when the area has no hit", async () => {
    renderPicker([-9.3, 38.6, -9.0, 38.8], (boxed) => (boxed ? [] : [FAR]));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search by name" }), "Cascais");
    expect(await screen.findByRole("button", { name: /Hotel Cascais/ })).toBeInTheDocument();
    expect(screen.getByText("Nothing found in this area. Showing results from further away.")).toBeInTheDocument();
  });

  it("has no further-away button without an area box", async () => {
    const fetchMock = renderPicker(null, () => [HOTEL]);
    await userEvent.type(screen.getByRole("searchbox", { name: "Search by name" }), "Hotel");
    await screen.findByRole("button", { name: /Hotel Alfama/ });
    expect(screen.queryByRole("button", { name: "Search further away" })).not.toBeInTheDocument();
    expect(urls(fetchMock).every((u) => !u.searchParams.has("bbox"))).toBe(true);
  });
});
