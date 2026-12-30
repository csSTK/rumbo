import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { weatherQuery } from "../../weather/api";
import { renderWithI18n } from "../../../test/renderWithI18n";
import type { Day, Leg, Lodging, PlaceBrief, Stop } from "../api";
import { DayTimeline } from "./DayTimeline";

afterEach(async () => {
  vi.restoreAllMocks();
  await db.clearAll();
});

const place = (id: string, name: string, lng: number, lat: number): PlaceBrief => ({
  id, name, longitude: lng, latitude: lat, country_code: "PT", timezone: "Europe/Lisbon",
});
const stop = (id: string, name: string, lng: number, lat: number, position: number): Stop =>
  ({
    id, day_id: "x", position, place_id: `p-${id}`, place: place(`p-${id}`, name, lng, lat), kind: "sight",
    planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: "manual", version: 1,
  }) as unknown as Stop;
const lodging = (id: string, name: string): Lodging =>
  ({ id, trip_id: "t", place_id: `p-${id}`, place: place(`p-${id}`, name, -9.1, 38.7), booking_id: null, notes: null, version: 1, days: [] }) as Lodging;
const day = (id: string, position: number, stops: Stop[], lodgingId: string | null): Day =>
  ({ id, trip_id: "t", position, title: null, notes: null, overnight_stop_id: null, stay_id: null, lodging_id: lodgingId, version: 1, stops }) as Day;
const walk = (from: string, to: string): Leg =>
  ({ from_stop_id: from, to_stop_id: to, status: "computed", mode: "walk", distance_m: 900, duration_s: 600, geometry: null, toll_countries: [] }) as unknown as Leg;

const belem = stop("s1", "Belem", -9.2, 38.69, 0);
const alfama = stop("s2", "Alfama", -9.13, 38.71, 1);
const chiado = stop("s3", "Chiado", -9.14, 38.71, 2);
const d1 = day("d1", 0, [belem], "L1");
const d2 = day("d2", 1, [alfama, chiado], "L2");
const lodgings = [lodging("L1", "Hotel Ana"), lodging("L2", "Hotel Sol")];
const trip = { start_date: "2026-12-01", destination: null };

interface Opts {
  open?: Day;
  days?: Day[];
  canEdit?: boolean;
  walking?: boolean;
  legs?: Leg[];
  onRemove?: (s: Stop) => void;
  onMove?: (s: Stop, to: number) => void;
  onIdeas?: () => void;
  rainOn?: string;
}

async function renderTimeline(o: Opts = {}) {
  const days = o.days ?? [d1, d2];
  const open = o.open ?? d2;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (o.rainOn) {
    client.setQueryData(weatherQuery("t").queryKey, {
      rows: [{ day_id: o.rainOn, date: "2026-12-02", weather_code: 63, temp_max: 9, temp_min: 5, precipitation_mm: 8, precipitation_probability: 90, wind_gusts_kmh: 20, location_name: "Lisbon" }],
      fetchedAt: "2026-12-02T08:00:00Z",
      fromDevice: false,
    });
  }
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <DayTimeline
        tripId="t"
        day={open}
        days={days}
        legs={o.legs ?? [walk("s1", "s2"), walk("s2", "s3")]}
        walking={o.walking ?? true}
        hasVehicle
        canEdit={o.canEdit ?? true}
        startDate="2026-12-01"
        etas={new Map()}
        etaOutdated={false}
        zones={undefined}
        lodgings={lodgings}
        transport={new Map()}
        trip={trip}
        stays={[]}
        onIdeas={o.onIdeas}
        slot={<div data-testid="slot">Add a stop</div>}
        onMove={o.onMove ?? vi.fn()}
        onRemove={o.onRemove ?? vi.fn()}
        onOpen={vi.fn()}
        onPickLodging={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe("DayTimeline", () => {
  it("shows the opening hours of a stop's place offline and Hours unknown for a place without a rule", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
    const withHours = { ...alfama, place: { ...alfama.place, opening_hours: "Mo-Su 10:00-18:00" } } as Stop;
    const open = { ...d2, stops: [withHours, chiado] };
    renderTimeline({ days: [d1, open], open });
    expect(await screen.findByText("Open 10:00–18:00")).toBeInTheDocument();
    expect(screen.getAllByText("Hours unknown")).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it("orders wake up, legs, stops, empty slot, sleep and the sun line", async () => {
    renderTimeline();
    const wake = screen.getByText("Wake up at Hotel Ana");
    const connectors = screen.getAllByTestId("leg-connector");
    const first = screen.getByText("Alfama");
    const second = screen.getByText("Chiado");
    const slot = screen.getByTestId("slot");
    const sleep = screen.getByText("Hotel Sol");
    const sun = await screen.findByText(/^Sunrise /);
    expect(connectors).toHaveLength(2);
    const order = [wake, connectors[0], first, connectors[1], second, slot, sleep, sun];
    for (let i = 0; i < order.length - 1; i++) expect(before(order[i], order[i + 1])).toBe(true);
  });

  it("shows the leg into the first stop from the previous day's last stop on a city trip", () => {
    renderTimeline({ days: [d1, d2], legs: [walk("s1", "s2")] });
    expect(screen.getByRole("link", { name: "Take transit to Alfama (opens in a new tab)" })).toBeInTheDocument();
    expect(screen.getByText("Walk 10 min")).toBeInTheDocument();
  });

  it("shows no leg into the first stop on the first day of the trip", () => {
    renderTimeline({ open: d1, days: [d1, d2], legs: [] });
    expect(screen.queryByTestId("leg-connector")).not.toBeInTheDocument();
    expect(screen.queryByText(/Wake up/)).not.toBeInTheDocument();
  });

  it("hints that no bed was booked last night when the previous day has no lodging", () => {
    renderTimeline({ days: [day("d1", 0, [belem], null), d2] });
    expect(screen.getByText("No bed booked for last night")).toBeInTheDocument();
  });

  it("lets an editor remove a stop from the timeline", async () => {
    const onRemove = vi.fn();
    renderTimeline({ onRemove });
    await userEvent.click(screen.getByRole("button", { name: "Remove Alfama" }));
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: "s2" }));
  });

  it("lets an editor reorder a stop with the keyboard", async () => {
    const onMove = vi.fn();
    renderTimeline({ onMove });
    screen.getByRole("button", { name: "Reorder Alfama" }).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: "s2" }), 1);
  });

  it("gives a viewer no add, reorder or remove controls", () => {
    renderTimeline({ canEdit: false });
    expect(screen.queryByRole("button", { name: /^Remove / })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Reorder / })).not.toBeInTheDocument();
    expect(screen.getByText("Alfama")).toBeInTheDocument();
  });
});

// jsdom has no PointerEvent, so clientY would be dropped
class TestPointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}

describe("DayTimeline editing and empty states", () => {
  it("lets an editor drag a stop to a new position", () => {
    vi.stubGlobal("PointerEvent", TestPointerEvent);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const onMove = vi.fn();
    renderTimeline({ onMove });
    // 50px rows with a 10px gap, in list order: the leg connectors are not stop rows.
    document.querySelectorAll<HTMLElement>(".stop-row").forEach((el, i) => {
      el.getBoundingClientRect = () => ({ top: i * 60, height: 50, bottom: i * 60 + 50 }) as DOMRect;
    });
    const grip = screen.getByRole("button", { name: "Reorder Alfama" });
    fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 });
    fireEvent.pointerMove(grip, { clientY: 95, pointerId: 1 });
    fireEvent.pointerUp(grip, { clientY: 95, pointerId: 1 });
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: "s2" }), 1);
    vi.unstubAllGlobals();
  });

  it("says there are no stops yet on an empty day", () => {
    renderTimeline({ open: day("d2", 1, [], "L2"), days: [d1, day("d2", 1, [], "L2")], legs: [] });
    expect(screen.getByText("No stops yet.")).toBeInTheDocument();
  });

  it("links from last night's lodging to the first stop when no earlier stop exists", () => {
    const empty = day("d1", 0, [], "L1");
    renderTimeline({ days: [empty, d2], legs: [] });
    expect(screen.getByText("Wake up at Hotel Ana")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Take transit to Alfama (opens in a new tab)" });
    expect(link.getAttribute("href")).toContain("origin=38.7%2C-9.1");
  });

  it("offers Ideas to an editor on an empty day and calls onIdeas", async () => {
    const onIdeas = vi.fn();
    const empty = day("d2", 1, [], "L2");
    renderTimeline({ open: empty, days: [d1, empty], legs: [], onIdeas });
    await userEvent.click(screen.getByRole("button", { name: "Ideas" }));
    expect(onIdeas).toHaveBeenCalledTimes(1);
  });

  it("offers no Ideas on a day with stops or to a viewer", () => {
    renderTimeline({ onIdeas: vi.fn() });
    expect(screen.queryByRole("button", { name: "Ideas" })).not.toBeInTheDocument();
  });

  it("offers no Ideas to a viewer on an empty day", () => {
    const empty = day("d2", 1, [], "L2");
    renderTimeline({ open: empty, days: [d1, empty], legs: [], canEdit: false, onIdeas: vi.fn() });
    expect(screen.queryByRole("button", { name: "Ideas" })).not.toBeInTheDocument();
  });
});

describe("DayTimeline outdoor hint", () => {
  async function seedPlaces() {
    await db.places.put({ id: "p-s2", version: 1, deleted_at: null, name: "Alfama", category: "park" } as never);
    await db.places.put({ id: "p-s3", version: 1, deleted_at: null, name: "Chiado", category: "museum" } as never);
  }

  it("marks only the outdoor stop of a rainy day today, changes no order and writes no outbox entry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T09:00:00Z"));
    await seedPlaces();
    const onMove = vi.fn();
    await renderTimeline({ rainOn: "d2", onMove });
    expect(await screen.findAllByText("Outdoor")).toHaveLength(1);
    const names = screen.getAllByText(/^(Alfama|Chiado)$/).map((e) => e.textContent);
    expect(names).toEqual(["Alfama", "Chiado"]);
    expect(screen.getByText("Alfama").closest("li")).toHaveTextContent("Outdoor");
    expect(screen.getByText("Chiado").closest("li")).not.toHaveTextContent("Outdoor");
    expect(onMove).not.toHaveBeenCalled();
    expect(await db.outbox.count()).toBe(0);
    vi.useRealTimers();
  });

  it("shows no hint on a rainy day three days ahead", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T09:00:00Z"));
    await seedPlaces();
    await renderTimeline({ rainOn: "d2" });
    await new Promise((r) => setTimeout(r, 80));
    expect(screen.queryByText("Outdoor")).not.toBeInTheDocument();
    vi.useRealTimers();
  });
});

describe("DayTimeline drag", () => {
  class DragPointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  }

  it("marks the list as reordering while a stop is dragged so the connectors hide, and clears it after the drop", async () => {
    vi.stubGlobal("PointerEvent", DragPointerEvent);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await renderTimeline();
    const list = screen.getByRole("list", { name: "Timeline of Day 2" });
    expect(screen.getAllByTestId("leg-connector")).toHaveLength(2);
    expect(list).not.toHaveAttribute("data-reordering");
    const grip = screen.getByRole("button", { name: "Reorder Alfama" });
    fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 });
    expect(list).toHaveAttribute("data-reordering");
    fireEvent.pointerUp(grip, { clientY: 25, pointerId: 1 });
    expect(list).not.toHaveAttribute("data-reordering");
    vi.unstubAllGlobals();
  });
});
