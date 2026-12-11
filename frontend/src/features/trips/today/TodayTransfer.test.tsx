import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { i18n } from "../../../shared/i18n";
import type { Day } from "../api";
import { TodayTransfer } from "./TodayTransfer";

const TRIP = "t1";
const dayRow = (id: string, position: number, stay_id: string | null) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, position, title: null, notes: null, overnight_stop_id: null, lodging_id: null, stay_id,
});
const today = (n: number) => ({ id: `d${n}`, trip_id: TRIP, position: n, stay_id: n < 2 ? "sA" : "sB", stops: [] }) as unknown as Day;
const view = (n: number) => render(<TodayTransfer tripId={TRIP} day={today(n)} date="2027-06-03" timeZone={null} />);

async function seed(style = "city_trip") {
  await db.clearAll();
  await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: "Portugal", travel_style: style, start_date: "2027-06-01", end_date: "2027-06-04", role: "owner" } as never);
  await db.places.bulkPut([
    { id: "pl", version: 1, deleted_at: null, name: "Lisbon", latitude: 38.7, longitude: -9.1, country_code: "PT", timezone: "Europe/Lisbon" },
    { id: "pp", version: 1, deleted_at: null, name: "Porto", latitude: 41.1, longitude: -8.6, country_code: "PT", timezone: "Europe/Lisbon" },
  ] as never);
  await db.stays.bulkPut([
    { id: "sA", version: 1, trip_id: TRIP, place_id: "pl", position: 0, nights: 2, notes: null, deleted_at: null },
    { id: "sB", version: 1, trip_id: TRIP, place_id: "pp", position: 1, nights: 2, notes: null, deleted_at: null },
  ] as never);
  await db.days.bulkPut([dayRow("d0", 0, "sA"), dayRow("d1", 1, "sA"), dayRow("d2", 2, "sB"), dayRow("d3", 3, "sB")] as never);
}
beforeEach(() => seed());
afterEach(() => vi.restoreAllMocks());

describe("TodayTransfer", () => {
  it("shows a Getting to card with the four links, the names and today's date on the first day of the next stay", async () => {
    view(2);
    const card = await screen.findByRole("region", { name: "Getting to Porto" });
    const links = within(card).getByRole("group", { name: "Cheap transport from Lisbon to Porto" });
    expect(within(links).getAllByRole("link")).toHaveLength(4);
    expect(within(links).getByRole("link", { name: /Rome2rio/ })).toHaveAttribute("href", "https://www.rome2rio.com/map/Lisbon/Porto");
    expect(within(links).getByRole("link", { name: /Omio/ }).getAttribute("href")).toContain("departure_date=2027-06-03");
    expect(within(links).getByRole("link", { name: /FlixBus/ })).toHaveAttribute("target", "_blank");
  });

  it("shows the card for a backpacking trip", async () => {
    await seed("backpacking");
    view(2);
    expect(await screen.findByRole("region", { name: "Getting to Porto" })).toBeInTheDocument();
  });

  it("shows nothing on a normal day, on the first day of the trip or on a road trip", async () => {
    const { container } = view(3);
    await new Promise((r) => setTimeout(r, 50));
    expect(container).toBeEmptyDOMElement();
    view(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(container).toBeEmptyDOMElement();
    await seed("road_trip");
    view(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(container).toBeEmptyDOMElement();
  });

  it("hides the card when a booked transport covers the transfer", async () => {
    await db.bookings.put({
      id: "b1", version: 1, deleted_at: null, trip_id: TRIP, stop_id: null, type: "train", provider: "CP", confirmation_code: null,
      starts_at: "2027-06-03T08:00:00Z", ends_at: "2027-06-03T11:00:00Z", start_place_id: "pl", end_place_id: "pp", price_minor: null, currency: null,
      details: {}, has_attachment: false, source: "manual",
    } as never);
    const { container } = view(2);
    await new Promise((r) => setTimeout(r, 100));
    expect(container).toBeEmptyDOMElement();
  });

  it("is worded in German", async () => {
    await i18n.changeLanguage("de");
    view(2);
    expect(await screen.findByRole("region", { name: "Weg nach Porto" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Günstiger Transport von Lisbon nach Porto" })).toBeInTheDocument();
  });
});
