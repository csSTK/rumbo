import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../../shared/api/apiFetch";

export type TravelStyle = "road_trip" | "backpacking";
export type VehicleProfile = "car" | "camper" | "ev" | "motorbike";

export interface Trip {
  id: string;
  title: string;
  start_date: string | null;
  end_date: string | null;
  travel_style: TravelStyle;
  vehicle_profile: VehicleProfile | null;
  max_drive_minutes_per_day: number | null;
  ev_range_km: number | null;
  daily_budget_minor: number | null;
  daily_budget_currency: string | null;
  cover_image_url: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  role: "owner" | "editor" | "viewer";
}

export interface TripCreate {
  /** Client-generated so trips can be created offline later. */
  id: string;
  title: string;
  start_date?: string | null;
  end_date?: string | null;
  travel_style: TravelStyle;
  vehicle_profile?: VehicleProfile | null;
  daily_budget_minor?: number | null;
  daily_budget_currency?: string | null;
}

export const tripsQuery = queryOptions({
  queryKey: ["trips"],
  queryFn: () => apiFetch<Trip[]>("/trips"),
});

export function tripQuery(id: string) {
  return queryOptions({
    queryKey: ["trips", id],
    queryFn: () => apiFetch<Trip>(`/trips/${id}`),
  });
}

export interface PlaceBrief {
  id: string;
  name: string;
  longitude: number;
  latitude: number;
  country_code: string;
}

export interface Stop {
  id: string;
  day_id: string;
  position: number;
  place_id: string;
  place: PlaceBrief;
  kind: string;
  planned_arrival: string | null;
  planned_departure: string | null;
  duration_minutes: number | null;
  notes: string | null;
  source: string;
  version: number;
}

export interface Day {
  id: string;
  trip_id: string;
  position: number;
  title: string | null;
  notes: string | null;
  overnight_stop_id: string | null;
  version: number;
  stops: Stop[];
}

export function daysQuery(tripId: string) {
  return queryOptions({
    queryKey: ["trips", tripId, "days"],
    queryFn: () => apiFetch<Day[]>(`/trips/${tripId}/days`),
  });
}

export function createTrip(body: TripCreate): Promise<Trip> {
  return apiFetch<Trip>("/trips", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export const STYLE_LABEL: Record<TravelStyle, string> = {
  road_trip: "Road trip",
  backpacking: "Backpacking",
};

export const VEHICLE_LABEL: Record<VehicleProfile, string> = {
  car: "Car",
  camper: "Camper",
  ev: "Electric car",
  motorbike: "Motorbike",
};

const dateFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const dateYearFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** "May 1 – May 8, 2027"; dates are plain YYYY-MM-DD, shown without time zone shifts. */
export function formatDateRange(
  start: string | null,
  end: string | null,
): string | null {
  if (!start) return null;
  const from = new Date(`${start}T00:00:00Z`);
  if (!end || end === start) return dateYearFormat.format(from);
  return `${dateFormat.format(from)} – ${dateYearFormat.format(new Date(`${end}T00:00:00Z`))}`;
}

export function formatDailyBudget(
  minor: number | null,
  currency: string | null,
): string | null {
  if (minor === null || !currency) return null;
  try {
    return `${new Intl.NumberFormat("en", { style: "currency", currency }).format(minor / 100)} / day`;
  } catch {
    return `${minor / 100} ${currency} / day`;
  }
}
