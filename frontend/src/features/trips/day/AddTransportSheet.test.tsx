import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { liveQuery } from "dexie";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { LOCAL_WRITE_TIMEOUT } from "../../../test/waits";
import type { PlaceBrief } from "../api";
import { readDays } from "../local";
import { seedItinerary, type SeedDay } from "../testSeed";
import { AddTransportSheet } from "./AddTransportSheet";
import { renderWithI18n } from "../../../test/renderWithI18n";
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";
import { dayDefaults, gapDefaults } from "./transportDefaults";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, className }: { children: React.ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>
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
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, origin_place_id: "p-ham",
};
const day = (id: string, position: number, stay: string | null = null): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, stay_id: stay, version: 1, stops: [] }) as SeedDay;
const place = (id: string, name: string, timezone: string | null) => ({
  id, version: 1, deleted_at: null, name, longitude: 0, latitude: 0, address: null, country_code: "XX", timezone, category: "city",
});
const brief = (id: string, name: string, timezone: string | null): PlaceBrief => ({ id, name, longitude: 0, latitude: 0, country_code: "XX", timezone });
const HAM = brief("p-ham", "Hamburg", "Europe/Berlin");
const PEK = brief("p-pek", "Beijing", "Asia/Shanghai");

async function seed(role: "owner" | "editor" | "viewer" = "owner") {
  await seedItinerary(trip, role, [day("d1", 0), day("d2", 1, "st1"), day("d3", 2, "st1")]);
  await db.places.bulkPut([place("p-ham", "Hamburg", "Europe/Berlin"), place("p-pek", "Beijing", "Asia/Shanghai")] as never[]);
  await db.stays.put({ id: "st1", trip_id: T, place_id: "p-pek", position: 0, nights: 2, notes: null, version: 1, deleted_at: null } as never);
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const outbox = () => db.outbox.where("table").equals("bookings").toArray();

async function renderSheet(defaults = { from: HAM, to: PEK, date: "2027-06-01" as string | null }) {
  await seed();
  const onClose = vi.fn();
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json([], { status: 200 }))));
  render(
    <QueryClientProvider client={client()}>
      <AddTransportSheet tripId={T} defaults={defaults} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { onClose };
}

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => userEvent.click(screen.getByRole("button", { name: "Add transport" }));

describe("AddTransportSheet", () => {
  it("adopts the trip origin that loads after the sheet opened, until the user picks a place", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json([], { status: 200 }))));
    render(
      <QueryClientProvider client={client()}>
        <AddTransportSheet tripId={T} defaults={{ from: null, to: null, date: "2027-06-01" }} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("group", { name: "From" })).not.toBeInTheDocument();
    await seed();
    await waitFor(() => expect(screen.getByRole("group", { name: "From" })).toHaveTextContent("Hamburg"));
    expect(screen.getByRole("group", { name: "To" })).toHaveTextContent("Hamburg");
  });

  it("keeps a place the user picked and an end the user cleared when the origin is there", async () => {
    await seed();
    const found = { id: "p-fra", name: "Frankfurt Airport", longitude: 8.5, latitude: 50, address: "Frankfurt", country_code: "DE", timezone: "Europe/Berlin", category: "airport" };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json([found]))));
    render(
      <QueryClientProvider client={client()}>
        <AddTransportSheet tripId={T} defaults={{ from: null, to: null, date: "2027-06-01" }} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    const group = (name: string) => screen.getByRole("group", { name });
    await waitFor(() => expect(group("From")).toHaveTextContent("Hamburg"));
    await userEvent.click(within(group("From")).getByRole("button", { name: /Change/ }));
    await userEvent.click(within(group("To")).getByRole("button", { name: /Change/ }));
    await userEvent.type(screen.getByLabelText("From"), "Frank");
    await userEvent.click(await screen.findByRole("button", { name: /Frankfurt Airport/ }));
    // The trip re-emits from the local store; the origin must not overwrite either end.
    // The sheet's live query and this one watch the same table, so once this one has seen the new version the
    // re-emitted trip has been delivered; no fixed sleep.
    const reEmitted = new Promise<void>((resolve) => {
      const sub = liveQuery(() => db.trips.get(T)).subscribe((row) => {
        if (row?.version === 2) {
          queueMicrotask(() => sub.unsubscribe());
          resolve();
        }
      });
    });
    await db.trips.update(T, { version: 2 } as never);
    await reEmitted;
    await act(async () => {});
    expect(group("From")).toHaveTextContent("Frankfurt Airport");
    expect(screen.queryByRole("group", { name: "To" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("To")).toBeInTheDocument();
  });

  it("queues a flight with UTC times converted from each place's zone and the number", async () => {
    const { onClose } = await renderSheet();
    await userEvent.type(screen.getByLabelText("Flight number"), "LH 720");
    fill("Departure time", "18:40");
    fill("Arrival date", "2027-06-02");
    fill("Arrival time", "10:55");
    await submit();
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: LOCAL_WRITE_TIMEOUT });
    const [entry] = await outbox();
    expect(entry.data).toMatchObject({
      trip_id: T,
      type: "flight",
      starts_at: "2027-06-01T16:40:00.000Z",
      ends_at: "2027-06-02T02:55:00.000Z",
      start_place_id: "p-ham",
      end_place_id: "p-pek",
      details: { flight_number: "LH 720" },
    });
    expect(entry.data).not.toHaveProperty("traveller_ids");
  });

  it("stores the number of a ferry as route_number and of a bus as line", async () => {
    await renderSheet();
    await userEvent.selectOptions(screen.getByLabelText("Type"), "ferry");
    await userEvent.type(screen.getByLabelText("Route number"), "R7");
    fill("Departure time", "08:00");
    fill("Arrival time", "20:00");
    await submit();
    await waitFor(async () => expect(await outbox()).toHaveLength(1), { timeout: LOCAL_WRITE_TIMEOUT });
    expect((await outbox())[0].data).toMatchObject({ type: "ferry", details: { route_number: "R7" } });
  });

  it("rejects an arrival before the departure with an inline message and writes nothing", async () => {
    await renderSheet();
    await userEvent.type(screen.getByLabelText("Flight number"), "LH 720");
    fill("Departure time", "18:40");
    fill("Arrival date", "2027-06-01");
    fill("Arrival time", "10:55"); // 08:55 UTC, before the 16:40 UTC departure
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("The arrival must be after the departure.");
    expect(await outbox()).toHaveLength(0);
  });

  it("asks for the flight number and for both times", async () => {
    await renderSheet();
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter the flight number.");
    await userEvent.type(screen.getByLabelText("Flight number"), "LH 720");
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter the date and time of departure and arrival.");
  });

  it("offers a search for a missing end and caches the picked place when saving", async () => {
    await seedItinerary({ ...trip, origin_place_id: null }, "owner", [day("d1", 0)]);
    const found = { id: "p-fra", name: "Frankfurt Airport", longitude: 8.5, latitude: 50, address: "Frankfurt", country_code: "DE", timezone: "Europe/Berlin", category: "airport" };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json([found]))));
    render(
      <QueryClientProvider client={client()}>
        <AddTransportSheet tripId={T} defaults={{ from: null, to: PEK, date: "2027-06-01" }} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    await userEvent.type(screen.getByLabelText("From"), "Frank");
    await userEvent.click(await screen.findByRole("button", { name: /Frankfurt Airport/ }));
    await userEvent.type(screen.getByLabelText("Flight number"), "LH 1");
    fill("Departure time", "06:00");
    fill("Arrival date", "2027-06-02");
    fill("Arrival time", "09:00");
    await submit();
    await waitFor(async () => expect(await outbox()).toHaveLength(1), { timeout: LOCAL_WRITE_TIMEOUT });
    expect((await outbox())[0].data).toMatchObject({ start_place_id: "p-fra" });
    expect(await db.places.get("p-fra")).toMatchObject({ name: "Frankfurt Airport", timezone: "Europe/Berlin" });
  });
});

describe("transport defaults", () => {
  const stay = (id: string, place: PlaceBrief, positions: number[]) =>
    ({ id, trip_id: T, place_id: place.id, place, position: 0, nights: positions.length, notes: null, version: 1, days: positions.map((p) => ({ id: `d${p}`, position: p, stops: [] })) }) as never;
  const stays = [stay("a", brief("p-a", "Lisbon", null), [0, 1]), stay("b", brief("p-b", "Porto", null), [3, 4])];

  it("gap: previous stay to the next stay, first gap from the origin, last gap back to it", () => {
    expect(gapDefaults(stays, stays[1], HAM, "2027-06-01")).toMatchObject({ from: { name: "Lisbon" }, to: { name: "Porto" }, date: "2027-06-02" });
    expect(gapDefaults(stays, stays[0], HAM, "2027-06-01")).toMatchObject({ from: { name: "Hamburg" }, to: { name: "Lisbon" }, date: "2027-06-01" });
    expect(gapDefaults(stays, null, HAM, "2027-06-01")).toMatchObject({ from: { name: "Porto" }, to: { name: "Hamburg" }, date: "2027-06-05" });
  });

  it("gap: never departs after the arrival, also when the first stay starts on a later day", () => {
    const late = [stay("c", brief("p-c", "Beijing", null), [1, 2])];
    expect(gapDefaults(late, late[0], HAM, "2027-06-01")).toMatchObject({ date: "2027-06-01" });
    const first = [stay("d", brief("p-d", "Beijing", null), [0, 1])];
    expect(gapDefaults(first, first[0], HAM, "2027-06-01")).toMatchObject({ date: "2027-06-01" });
    expect(gapDefaults(stays, stays[1], HAM, "2027-06-01").date! <= "2027-06-04").toBe(true);
  });

  it("day: a travel day between stays, and no origin means search", () => {
    expect(dayDefaults(stays, { position: 2, stay_id: null }, HAM, "2027-06-01")).toMatchObject({ from: { name: "Lisbon" }, to: { name: "Porto" }, date: "2027-06-03" });
    expect(dayDefaults(stays, { position: 5, stay_id: null }, null, null)).toMatchObject({ from: { name: "Porto" }, to: null, date: null });
  });
});

describe("Add transport entry points", () => {
  async function setup(role: "owner" | "editor" | "viewer", selectedId: string | null) {
    await seed(role);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "not_found", message: "no" }, { status: 404 }))));
    const days = await readDays(db, T);
    const queryClient = client();
    const view = (selected: string | null) => (
      <QueryClientProvider client={queryClient}>
        <DaySheet
          tripId={T} days={days} selectedId={selected} onSelect={vi.fn()} canEdit={role !== "viewer"} role={role}
          legs={[]} travelStyle="city_trip" issues={[]} dailyBudget={null} onRetryLegs={vi.fn()} retryingLegs={false}
          onPoiMarkers={vi.fn()} onChargerMarkers={vi.fn()} onPollMarkers={vi.fn()}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(view(selectedId));
    return { rerender: (next: string | null) => rerender(view(next)) };
  }

  it("opens from a day with the origin and next stay as defaults", async () => {
    const { rerender } = await setup("owner", null);
    // The sheet takes its defaults (the trip origin among them) from the day view when it opens, and the
    // origin arrives from the local store asynchronously. The overview shows the origin row once it has
    // loaded, so wait for that, then select the day and open the sheet.
    await screen.findByRole("group", { name: "Start: Hamburg" });
    rerender("d1");
    await userEvent.click(await screen.findByRole("button", { name: "More for this day" }));
    const add = await screen.findByRole("button", { name: "Add transport" });
    await userEvent.click(add);
    const dialog = await screen.findByRole("dialog", { name: "Add transport" });
    expect(await within(dialog).findByRole("group", { name: "From" })).toHaveTextContent("Hamburg");
    expect(within(dialog).getByRole("group", { name: "To" })).toHaveTextContent("Beijing");
    expect(within(dialog).getByLabelText("Departure date")).toHaveValue("2027-06-01");
  });

  it("opens from the origin rows of the stay list", async () => {
    await setup("editor", null);
    const start = await screen.findByRole("group", { name: "Start: Hamburg" });
    await userEvent.click(within(start).getByRole("button", { name: "Add transport from Hamburg to Beijing" }));
    expect(await screen.findByRole("dialog", { name: "Add transport" })).toBeInTheDocument();
  });

  it("gives viewers no entry points", async () => {
    await setup("viewer", "d1");
    await screen.findByRole("group", { name: "Participants" }).catch(() => undefined);
    expect(screen.queryByRole("button", { name: /^Add transport( from .+ to .+)?$/ })).not.toBeInTheDocument();
  });

  it("gives viewers no entry points in the stay list", async () => {
    await setup("viewer", null);
    await screen.findByRole("group", { name: "Start: Hamburg" });
    expect(screen.queryByRole("button", { name: /^Add transport( from .+ to .+)?$/ })).not.toBeInTheDocument();
  });
});

describe("AddTransportSheet (de)", () => {
  it("shows German labels and the arrival error", async () => {
    await seed();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json([]))));
    await renderWithI18n(
      <QueryClientProvider client={client()}>
        <AddTransportSheet tripId={T} defaults={{ from: HAM, to: PEK, date: "2027-06-01" }} onClose={vi.fn()} />
      </QueryClientProvider>,
      { language: "de" },
    );
    await userEvent.type(await screen.findByLabelText("Flugnummer"), "LH 720");
    fill("Abfahrtszeit", "18:40");
    fill("Ankunftszeit", "10:55");
    await userEvent.click(screen.getByRole("button", { name: "Transport hinzufügen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Die Ankunft muss nach der Abfahrt liegen.");
  });
});
