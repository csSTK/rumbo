import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { renderWithI18n } from "../../../test/renderWithI18n";
import { readDays } from "../local";
import { seedItinerary, type SeedStop } from "../testSeed";
import { SplitDriveSheet, SplitUndoNotice } from "./SplitDriveSheet";
import type { OvernightSuggestions } from "./splitDriveTypes";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";
const trip = { id: T, title: "Trip", start_date: null, end_date: null, travel_style: "road_trip", version: 1, created_at: NOW, updated_at: NOW };

const stop = (id: string, position: number): SeedStop => ({
  id,
  position,
  place_id: `p-${id}`,
  place: { id: `p-${id}`, name: `Place ${id}`, longitude: 0, latitude: position, country_code: "ES" },
  kind: "sight",
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: "manual",
  version: 1,
});

const place = (id: string, name: string) => ({ id, name, longitude: -3, latitude: 40, address: null, country_code: "ES", timezone: "Europe/Madrid", category: "camp_site", bbox: null });
const candidate = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  place: place(id, name),
  category: "campsite",
  distance_m: 1500,
  services: null,
  has_charger_nearby: false,
  ...extra,
});

const SUGGESTION: OvernightSuggestions = {
  travel_style: "road_trip",
  limit_minutes: 480,
  total_minutes: 1300,
  nights: [
    { index: 1, longitude: -3, latitude: 40, drive_minutes: 430, stop_ids: ["a"], candidates: [candidate("c1", "Camping Uno", { services: { water: true, power: false, toilets: null } }), candidate("c1b", "Camping Dos")] },
    { index: 2, longitude: -4, latitude: 41, drive_minutes: 430, stop_ids: ["b"], candidates: [candidate("c2", "Parking Tres", { category: "overnight_parking", has_charger_nearby: true })] },
  ],
  last_part_minutes: 440,
  last_part_stop_ids: ["c"],
};

beforeEach(async () => {
  await seedItinerary(trip, "editor", [{ id: "d1", trip_id: T, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [stop("a", 0), stop("b", 1), stop("c", 2)] }]);
});

async function renderSheet(respond: () => Promise<Response>, language: "en" | "de" = "en") {
  const fetchMock = vi.fn((_url?: unknown, _init?: unknown) => respond());
  vi.stubGlobal("fetch", fetchMock);
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <SplitDriveSheet tripId={T} dayId="d1" onClose={onClose} />
      <SplitUndoNotice dayId="d1" />
    </QueryClientProvider>,
    { language },
  );
  return { fetchMock, onClose };
}

const ok = (body: unknown = SUGGESTION) => () => Promise.resolve(Response.json(body));
const fail = (status: number, code: string) => () => Promise.resolve(Response.json({ code, message: "x" }, { status }));

describe("SplitDriveSheet", () => {
  it("asks the endpoint for the day and shows one card per night with the first candidate checked", async () => {
    const { fetchMock } = await renderSheet(ok());
    const first = await screen.findByRole("group", { name: "Night 1" });
    const second = screen.getByRole("group", { name: "Night 2" });
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/trips/${T}/days/d1/overnight-suggestions`);
    expect(within(first).getByText("about 7 h 10 min on the road")).toBeInTheDocument();
    expect(within(first).getByRole("radio", { name: /Camping Uno/ })).toBeChecked();
    expect(within(first).getByRole("radio", { name: /Camping Dos/ })).not.toBeChecked();
    expect(within(second).getByRole("radio", { name: /Parking Tres/ })).toBeChecked();
    expect(within(second).getByText("Charger nearby")).toBeInTheDocument();
    expect(within(first).getByText("Water: yes")).toBeInTheDocument();
    expect(within(first).getByText("Power: no")).toBeInTheDocument();
  });

  it("applies the picked candidates through the writer, closes and then offers Undo until it is used", async () => {
    const { onClose } = await renderSheet(ok());
    await userEvent.click(await screen.findByRole("radio", { name: /Camping Dos/ }));
    await userEvent.click(screen.getByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    const days = await readDays(db, T);
    expect(days).toHaveLength(3);
    const stops = await db.stops.toArray();
    expect(stops.some((s) => s.place_id === "c1b")).toBe(true);
    expect(stops.some((s) => s.place_id === "c1")).toBe(false);
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await vi.waitFor(async () => expect(await readDays(db, T)).toHaveLength(1));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument());
  });

  it("says a connection is needed when opened offline without a result", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { fetchMock } = await renderSheet(ok());
    expect(await screen.findByText("Splitting a drive needs a connection to look for places to sleep.")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Split the drive" })).not.toBeInTheDocument();
  });

  it("still applies a loaded preview after the device goes offline", async () => {
    const { onClose } = await renderSheet(ok());
    await screen.findByRole("group", { name: "Night 1" });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    await userEvent.click(screen.getByRole("button", { name: "Split the drive" }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(await readDays(db, T)).toHaveLength(3);
  });

  it.each([
    [422, "within_limit", "This day is already within your daily driving limit."],
    [422, "no_route", "The route of this day is not computed yet. Try again in a moment."],
    [422, "too_many_nights", "This drive would need too many nights to split here."],
    [422, "not_road_trip", "Splitting a drive is only for road trips."],
    [429, "rate_limited", "The place search is busy right now. Try again in a minute."],
    [502, "bad_gateway", "The place search is not available right now. Try again later."],
  ])("shows the text for %i %s", async (status, code, text) => {
    await renderSheet(fail(status, code));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Split the drive" })).not.toBeInTheDocument();
  });

  it("shows a network message when the request cannot be sent", async () => {
    await renderSheet(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await screen.findByText("Could not reach the server. Check your connection and try again.")).toBeInTheDocument();
  });

  it.each([
    [429, "rate_limited"],
    [502, "bad_gateway"],
  ])("offers Try again after %i and loads the suggestions again on click", async (status, code) => {
    let calls = 0;
    const { fetchMock } = await renderSheet(() => (++calls === 1 ? fail(status, code)() : ok()()));
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("group", { name: "Night 1" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("offers Try again after a network error", async () => {
    let calls = 0;
    await renderSheet(() => (++calls === 1 ? Promise.reject(new TypeError("Failed to fetch")) : ok()()));
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("group", { name: "Night 1" })).toBeInTheDocument();
  });

  it("offers no Try again for a 422 code", async () => {
    await renderSheet(fail(422, "within_limit"));
    await screen.findByText("This day is already within your daily driving limit.");
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("shows a busy state, fires one request per press and keeps focus in the sheet", async () => {
    let calls = 0;
    let release: (response: Response) => void = () => undefined;
    const { fetchMock } = await renderSheet(() => {
      calls += 1;
      if (calls === 1) return fail(429, "rate_limited")();
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Looking for places to sleep…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    release(Response.json(SUGGESTION));
    expect(await screen.findByRole("group", { name: "Night 1" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("disables Apply and says so when a night has no candidates", async () => {
    await renderSheet(ok({ ...SUGGESTION, nights: [SUGGESTION.nights[0], { ...SUGGESTION.nights[1], candidates: [] }] }));
    const second = await screen.findByRole("group", { name: "Night 2" });
    expect(within(second).getByText("No place to sleep found near here.")).toBeInTheDocument();
    expect(within(second).getByText("Add a place to sleep near here yourself, or shorten the drive.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Split the drive" })).toBeDisabled();
  });

  it("labels a hotel candidate", async () => {
    const hotel = candidate("h1", "Hotel Sol", { category: "hotel" });
    await renderSheet(ok({ ...SUGGESTION, nights: [{ ...SUGGESTION.nights[0], candidates: [hotel] }] }));
    const group = await screen.findByRole("group", { name: "Night 1" });
    expect(within(group).getByText(/^Hotel · /)).toBeInTheDocument();
  });

  it("says up front and disables Apply when the day's lodging also covers the day before", async () => {
    await db.lodgings.put({ id: "l1", trip_id: T, place_id: "p-a", booking_id: null, notes: null, version: 1, deleted_at: null } as never);
    await db.days.put({ id: "d0", trip_id: T, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, lodging_id: "l1", deleted_at: null } as never);
    await db.days.update("d1", { position: 1, lodging_id: "l1" });
    await renderSheet(ok());
    expect(await screen.findByText(/lodging also covers the day before/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Split the drive" })).toBeDisabled();
    expect(await db.days.count()).toBe(2);
  });

  it("renders in German", async () => {
    await renderSheet(ok(), "de");
    expect(await screen.findByRole("group", { name: "Nacht 1" })).toBeInTheDocument();
    expect(screen.getAllByText("etwa 7 Std. 10 Min. unterwegs")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Fahrt aufteilen" })).toBeInTheDocument();
    expect(screen.getAllByText(/ca\. 1,5 km entfernt/).length).toBeGreaterThan(0);
  });
});
