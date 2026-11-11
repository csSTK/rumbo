import { fromMinor } from "../../shared/money";
import { queryOptions } from "@tanstack/react-query";
import { ApiError, apiFetch } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";

export type TravelStyle = "road_trip" | "backpacking" | "city_trip";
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
  /** The trip's headline place (city trips: the city); null when none was chosen. */
  destination_place_id: string | null;
  /** The destination place joined from the local store; null when none or not synced yet. */
  destination: PlaceBrief | null;
  version: number;
  created_at: string;
  updated_at: string;
  role: "owner" | "editor" | "viewer";
}

export interface TripCreate {
  /** Client-generated: trips are created locally first and synced later. */
  id: string;
  title: string;
  start_date?: string | null;
  end_date?: string | null;
  travel_style: TravelStyle;
  vehicle_profile?: VehicleProfile | null;
  daily_budget_minor?: number | null;
  daily_budget_currency?: string | null;
  destination_place_id?: string | null;
}

/** Changed trip fields; the server rejects null for title and travel_style. */
export type TripPatch = Partial<
  Pick<
    Trip,
    | "title"
    | "start_date"
    | "end_date"
    | "travel_style"
    | "vehicle_profile"
    | "daily_budget_minor"
    | "daily_budget_currency"
    | "destination_place_id"
  >
>;

export interface PlaceBrief {
  id: string;
  name: string;
  longitude: number;
  latitude: number;
  country_code: string;
  /** IANA zone of the place; null when unknown. Local days carry it from the stored place. */
  timezone: string | null;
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
  /** The stay (nights at one place) the day belongs to; null for a day outside any stay. */
  stay_id?: string | null;
  version: number;
  stops: Stop[];
}

/** A run of nights at one place, with its days (in trip order) joined from the local store. */
export interface Stay {
  id: string;
  trip_id: string;
  place_id: string;
  place: PlaceBrief;
  position: number;
  nights: number;
  notes: string | null;
  version: number;
  days: Day[];
}

export const STYLE_LABEL: Record<TravelStyle, string> = {
  road_trip: "Road trip",
  backpacking: "Backpacking",
  city_trip: "City trip",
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
    return `${new Intl.NumberFormat("en", { style: "currency", currency }).format(fromMinor(minor, currency))} / day`;
  } catch {
    return `${fromMinor(minor, currency)} ${currency} / day`;
  }
}

export type StopKind = "sight" | "food" | "sleep" | "fuel" | "charging" | "transport" | "other";

export const STOP_KINDS: StopKind[] = ["sight", "food", "sleep", "fuel", "charging", "transport", "other"];

export const STOP_KIND_LABEL: Record<StopKind, string> = {
  sight: "Sight",
  food: "Food",
  sleep: "Sleep",
  fuel: "Fuel",
  charging: "Charging",
  transport: "Transport",
  other: "Other",
};

export interface PlaceResult {
  id: string;
  name: string;
  longitude: number;
  latitude: number;
  address: string | null;
  country_code: string;
  timezone: string | null;
  category: string | null;
}

export function placeSearchQuery(q: string, near: [number, number] | null) {
  const params = new URLSearchParams({ q });
  if (near) params.set("near", `${near[0]},${near[1]}`);
  return queryOptions({
    queryKey: ["places", "search", q, near],
    queryFn: () => apiFetch<PlaceResult[]>(`/places/search?${params}`),
    staleTime: 60_000,
  });
}

export interface StopPatch {
  position?: number;
  kind?: StopKind;
  planned_arrival?: string | null;
  planned_departure?: string | null;
  notes?: string | null;
}

export interface Leg {
  /** Set for synced legs; placeholders have none. */
  id?: string;
  from_stop_id: string;
  to_stop_id: string;
  status: "computed" | "uncomputed" | "not_applicable";
  mode: string | null;
  distance_m: number | null;
  duration_s: number | null;
  /** [lon, lat] pairs along the road. */
  geometry: [number, number][] | null;
  toll_countries: string[];
}

export type IssueCode =
  | "drive_time_exceeded"
  | "day_overfull"
  | "closed"
  | "no_overnight"
  | "ev_range"
  | "budget"
  | "unresolved_place"
  | "weather";

export interface Issue {
  severity: "error" | "warning";
  day_id: string | null;
  stop_id: string | null;
  code: IssueCode;
  message: string;
}

export function feasibilityQuery(tripId: string) {
  return queryOptions({
    queryKey: ["trips", tripId, "feasibility"],
    queryFn: () => apiFetch<Issue[]>(`/trips/${tripId}/feasibility`),
  });
}

export function recomputeLegs(tripId: string): Promise<Leg[]> {
  return apiFetch<Leg[]>(`/trips/${tripId}/legs/recompute`, { method: "POST" });
}

export interface StopEta {
  stop_id: string
  arrival: string | null
  departure: string | null
  arrival_fixed: boolean
  departure_fixed: boolean
  duration_minutes: number
  duration_is_default: boolean
  unknown: boolean
  next_day: boolean
}

export interface DaySchedule {
  day_id: string
  day_start: string
  stops: StopEta[]
  issues: Issue[]
}

const scheduleMetaKey = (tripId: string, dayId: string) => `schedule:${tripId}:${dayId}`

/** A schedule as the query returns it; `fromCache` is set when it is the stored copy, not a fresh answer. */
export type CachedDaySchedule = DaySchedule & { fromCache?: boolean }

/**
 * Server-computed arrival/departure per stop. Every successful fetch is kept (best effort) in the
 * Dexie `meta` table, which sign-out wipes. When the request fails because the network is
 * unreachable, the stored copy answers (flagged `fromCache`), also after a reload. A server answer
 * (ApiError) is never replaced by stale data; 403/404 also drop the stored copy.
 */
export const scheduleQuery = (tripId: string, dayId: string) =>
  queryOptions({
    queryKey: ['schedule', tripId, dayId],
    queryFn: async (): Promise<CachedDaySchedule> => {
      const key = scheduleMetaKey(tripId, dayId)
      try {
        const data = await apiFetch<DaySchedule>(`/trips/${tripId}/days/${dayId}/schedule`)
        try {
          await db.setMeta(key, data)
        } catch {
          // storage unavailable (quota, private mode): the fresh answer still counts
        }
        return data
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 403 || error.status === 404) await db.meta.delete(key).catch(() => undefined)
          throw error
        }
        const stored = await db.getMeta<DaySchedule>(key).catch(() => undefined)
        if (stored) return { ...stored, fromCache: true }
        throw error
      }
    },
    gcTime: Infinity,
    networkMode: 'always',
  })

/** Query key prefix of every day's schedule of a trip, to refetch them after edits synced. */
export const scheduleKeys = (tripId: string) => ['schedule', tripId] as const
