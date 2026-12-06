import { db } from "../../shared/offline/db";
import { seedItinerary, type SeedDay, type SeedStop } from "./testSeed";

export const T = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-09T10:00:00Z";

export const tripRow = (over: Record<string, unknown> = {}) => ({
  id: T, title: "Portugal", start_date: "2026-12-01", end_date: "2026-12-04", travel_style: "city_trip",
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, ...over,
});

const stop = (id: string, position: number): SeedStop => ({
  id, position, place_id: `p-${id}`,
  place: { id: `p-${id}`, name: `Spot ${id}`, longitude: -9, latitude: 38, country_code: "PT" },
  kind: "sight", planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: "manual", version: 1,
});

const day = (id: string, position: number, extra: Record<string, unknown>, stops: SeedStop[] = []): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops, ...extra }) as SeedDay;

const place = (id: string, name: string) => ({
  id, version: 1, deleted_at: null, name, longitude: -9, latitude: 38, address: null, country_code: "PT", timezone: null, category: "city",
});
const stayRow = (id: string, place_id: string, position: number, nights: number) => ({
  id, version: 1, trip_id: T, place_id, position, nights, notes: null, deleted_at: null,
});

/**
 * Lisbon (d1, d2: a stop on d2, a hotel on both) and Porto (d3, d4), or with `planned: false` four days
 * without any stay. `dated` false drops the start date.
 */
export async function seedTrip(role: "owner" | "editor" | "viewer" = "owner", opts: { planned?: boolean; dated?: boolean } = {}) {
  const planned = opts.planned ?? true;
  const trip = tripRow(opts.dated === false ? { start_date: null, end_date: null } : {});
  const days = planned
    ? [
        day("d1", 0, { stay_id: "A", lodging_id: "L" }),
        day("d2", 1, { stay_id: "A", lodging_id: "L" }, [stop("s2", 0)]),
        day("d3", 2, { stay_id: "B" }),
        day("d4", 3, { stay_id: "B" }),
      ]
    : [day("d1", 0, {}), day("d2", 1, {}), day("d3", 2, {}), day("d4", 3, {})];
  await seedItinerary(trip, role, days);
  await db.places.bulkPut([place("p-lisbon", "Lisbon"), place("p-porto", "Porto"), place("p-hotel", "Hotel Sol")] as never[]);
  if (planned) {
    await db.stays.bulkPut([stayRow("A", "p-lisbon", 0, 2), stayRow("B", "p-porto", 1, 2)] as never[]);
    await db.lodgings.put({ id: "L", version: 1, deleted_at: null, trip_id: T, place_id: "p-hotel", booking_id: null, notes: null } as never);
  }
}
