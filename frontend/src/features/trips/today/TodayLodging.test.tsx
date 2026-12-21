import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import type { Day } from "../api";
import { TodayLodging } from "./TodayLodging";

const TRIP = "t1";
const dayRow = (id: string, position: number, lodging_id: string | null) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, position, title: null, notes: null, overnight_stop_id: null, lodging_id,
});
const today = (n: number) => ({ id: `d${n}`, trip_id: TRIP, position: n, stops: [] }) as unknown as Day;
const view = (n: number) => render(<TodayLodging tripId={TRIP} day={today(n)} date="2027-06-02" timeZone={null} />);

beforeEach(async () => {
  await db.clearAll();
  await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: "Portugal" } as never);
  await db.places.bulkPut([
    { id: "p1", version: 1, deleted_at: null, name: "Hotel Sol", latitude: 38.7, longitude: -9.1, country_code: "PT", address: "Rua Azul 1" },
    { id: "p2", version: 1, deleted_at: null, name: "Hostel Mar", latitude: 38.8, longitude: -9.2, country_code: "PT", address: null },
  ] as never);
  await db.lodgings.bulkPut([
    { id: "l1", version: 1, deleted_at: null, trip_id: TRIP, place_id: "p1", booking_id: "b1", notes: null },
    { id: "l2", version: 1, deleted_at: null, trip_id: TRIP, place_id: "p2", booking_id: null, notes: null },
  ] as never);
  await db.bookings.put({
    id: "b1", version: 1, deleted_at: null, trip_id: TRIP, type: "accommodation", provider: "Sol", details: { check_in_time: "15:00" },
  } as never);
  await db.days.bulkPut([dayRow("d0", 0, "l1"), dayRow("d1", 1, "l1"), dayRow("d2", 2, "l2"), dayRow("d3", 3, null)] as never);
});
afterEach(() => vi.restoreAllMocks());

describe("TodayLodging", () => {
  it("shows check-in with the linked booking time, name, address and a map link from the local store", async () => {
    view(0);
    expect(await screen.findByText("Check-in from 15:00")).toBeInTheDocument();
    expect(await screen.findByText("Rua Azul 1")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Hotel Sol.*\(opens in a new tab\)/ })).toHaveAttribute("href", expect.stringContaining("38.7"));
  });
  it("ignores a check-in time on a linked booking that is not an accommodation", async () => {
    await db.bookings.put({ id: "b1", version: 1, deleted_at: null, trip_id: TRIP, type: "flight", provider: "X", details: { check_in_time: "15:00" } } as never);
    view(0);
    expect(await screen.findByText("Check-in")).toBeInTheDocument();
    expect(screen.queryByText(/15:00/)).not.toBeInTheDocument();
  });
  it("shows plain check-in when the linked booking was deleted", async () => {
    await db.bookings.update("b1", { deleted_at: "2027-01-01T00:00:00Z" } as never);
    view(0);
    expect(await screen.findByText("Check-in")).toBeInTheDocument();
    expect(screen.queryByText(/15:00/)).not.toBeInTheDocument();
  });
  it("shows night n of N on a middle night", async () => {
    view(1);
    expect(await screen.findByText("Night 2 of 2")).toBeInTheDocument();
  });
  it("shows check-out and check-in on a hotel switch day", async () => {
    view(2);
    expect(await screen.findByText("Check-out")).toBeInTheDocument();
    expect(screen.getByText("Check-in")).toBeInTheDocument();
    expect(screen.getByText("Hotel Sol")).toBeInTheDocument();
    expect(screen.getByText("Hostel Mar")).toBeInTheDocument();
  });
  it("shows only check-out the day after the last night", async () => {
    view(3);
    expect(await screen.findByText("Check-out")).toBeInTheDocument();
    expect(screen.getByText("Hostel Mar")).toBeInTheDocument();
    expect(screen.queryByText(/Night/)).not.toBeInTheDocument();
  });
  it("renders nothing without lodgings", async () => {
    await db.days.toCollection().modify({ lodging_id: null });
    const { container } = view(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(container).toBeEmptyDOMElement();
  });
});
