import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../shared/offline/db";
import { renderWithI18n } from "../../../test/renderWithI18n";
import type { Day } from "../api";
import { TodayEssentials } from "./TodayEssentials";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, className }: { children: React.ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}));

const TRIP = "t1";
const dayRow = (id: string, position: number, stay_id: string | null) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, position, title: null, notes: null, overnight_stop_id: null, stay_id,
});
const place = (id: string, country_code: string | null) => ({
  id, version: 1, deleted_at: null, name: `Place ${id}`, latitude: 1, longitude: 2, country_code,
});
const stopRow = (id: string, day_id: string, place_id: string, position: number) => ({
  id, version: 1, deleted_at: null, day_id, place_id, position, kind: "sight", planned_arrival: null, planned_departure: null,
  duration_minutes: null, notes: null, source: "manual",
});
const today = (id: string) => ({ id, trip_id: TRIP, position: 0, stops: [] }) as unknown as Day;
const view = async (id: string, language: "en" | "de" = "en") =>
  renderWithI18n(<TodayEssentials tripId={TRIP} day={today(id)} date="2027-06-02" timeZone={null} />, { language });

beforeEach(async () => {
  await db.clearAll();
  await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: "Trip" } as never);
  await db.memberships.put({ trip_id: TRIP, role: "viewer" });
});

describe("TodayEssentials", () => {
  it("shows the card of the stay's country with a link to the Essentials page, also for a viewer", async () => {
    await db.places.bulkPut([place("pj", "JP"), place("pa", "PT")] as never);
    await db.stays.put({ id: "s1", version: 1, deleted_at: null, trip_id: TRIP, place_id: "pj", position: 0, nights: 2, notes: null } as never);
    await db.days.put(dayRow("d1", 0, "s1") as never);
    await db.stops.put(stopRow("a", "d1", "pa", 0) as never);
    await view("d1");
    expect(await screen.findByRole("heading", { name: "Japan" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Portugal" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "All essentials" })).toHaveAttribute("href", "/trips/$tripId/essentials");
  });
  it("falls back to the last stop's country on a day without a stay", async () => {
    await db.places.bulkPut([place("p1", "PT"), place("p2", "ES")] as never);
    await db.days.put(dayRow("d1", 0, null) as never);
    await db.stops.bulkPut([stopRow("a", "d1", "p1", 0), stopRow("b", "d1", "p2", 1)] as never);
    await view("d1");
    expect(await screen.findByRole("heading", { name: "Spain" })).toBeInTheDocument();
  });
  it("renders nothing without a resolvable country", async () => {
    await db.places.put(place("p1", "ZZ") as never);
    await db.days.put(dayRow("d1", 0, null) as never);
    await db.stops.put(stopRow("a", "d1", "p1", 0) as never);
    await view("d1");
    await new Promise((r) => setTimeout(r, 100)); // let the live local-store reads settle
    expect(screen.queryByRole("link", { name: "All essentials" })).not.toBeInTheDocument();
    expect(document.querySelector("[data-today-section='essentials']")).toBeNull();
  });
  it("shows 'No data yet' for a country without bundled data", async () => {
    await db.places.put(place("p1", "BV") as never);
    await db.days.put(dayRow("d1", 0, null) as never);
    await db.stops.put(stopRow("a", "d1", "p1", 0) as never);
    await view("d1");
    expect(await screen.findByText("No data yet")).toBeInTheDocument();
  });
  it("ignores a soft-deleted stop", async () => {
    await db.places.bulkPut([place("p1", "PT"), place("p2", "ES")] as never);
    await db.days.put(dayRow("d1", 0, null) as never);
    await db.stops.bulkPut([stopRow("a", "d1", "p1", 0), { ...stopRow("b", "d1", "p2", 1), deleted_at: "2027-01-01T00:00:00Z" }] as never);
    await view("d1");
    expect(await screen.findByRole("heading", { name: "Portugal" })).toBeInTheDocument();
  });
  it("renders in German", async () => {
    await db.places.put(place("p1", "JP") as never);
    await db.days.put(dayRow("d1", 0, null) as never);
    await db.stops.put(stopRow("a", "d1", "p1", 0) as never);
    await view("d1", "de");
    expect(await screen.findByRole("heading", { name: "Japan" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Reiseinfos" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Alle Reiseinfos" })).toBeInTheDocument();
  });
});
