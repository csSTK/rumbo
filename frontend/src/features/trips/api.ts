import { fromMinor } from "../../shared/money";
import { queryOptions } from "@tanstack/react-query";
import { ApiError, apiFetch } from "../../shared/api/apiFetch";
import { withPlaceName } from "../../shared/places/placeName";
import { db } from "../../shared/offline/db";
import { currentFormatters, i18n } from "../../shared/i18n";
import type { OvernightSuggestions } from "./day/splitDriveTypes";

export type TravelStyle = "road_trip" | "backpacking" | "city_trip";
export type VehicleProfile = "car" | "camper" | "ev" | "motorbike";

export interface Trip {
  id: string;
  title: string;
  start_date: string | null;
  end_date: string | null;
  travel_style: TravelStyle;
  vehicle_profile: VehicleProfile | null;
  /** Camper dimensions (metres, tonnes) the router avoids too-small roads for; null when not set. */
  vehicle_height_m?: number | null;
  vehicle_width_m?: number | null;
  vehicle_length_m?: number | null;
  vehicle_weight_t?: number | null;
  max_drive_minutes_per_day: number | null;
  ev_range_km: number | null;
  daily_budget_minor: number | null;
  daily_budget_currency: string | null;
  /** Litres or kWh per 100 km; a decimal string from the server, null when not set. */
  fuel_consumption_per_100: string | null;
  /** Price per litre or kWh in `fuel_price_currency`; a decimal string. */
  fuel_price: string | null;
  fuel_price_currency: string | null;
  /** `fuel_price` in the trip currency (server-converted, read-only); null until converted. */
  fuel_price_trip: string | null;
  /** Date of the exchange rate behind `fuel_price_trip` (read-only). */
  fuel_price_rate_date: string | null;
  /** What expenses, shares, balances and settlements are held in; fixed once the trip has any. */
  currency: string;
  cover_image_url: string | null;
  /** The trip's headline place (city trips: the city); null when none was chosen. */
  destination_place_id: string | null;
  /** The destination place joined from the local store; null when none or not synced yet. */
  destination: PlaceBrief | null;
  /** Where the trip starts and ends (home); null when none. */
  origin_place_id: string | null;
  /** The origin place joined from the local store; null when none or not synced yet. */
  origin: PlaceBrief | null;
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
  /** Defaults to the creator's home currency on the server. */
  currency?: string;
  destination_place_id?: string | null;
  origin_place_id?: string | null;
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
    | "vehicle_height_m"
    | "vehicle_width_m"
    | "vehicle_length_m"
    | "vehicle_weight_t"
    | "daily_budget_minor"
    | "daily_budget_currency"
    | "destination_place_id"
    | "origin_place_id"
    | "fuel_consumption_per_100"
    | "fuel_price"
    | "fuel_price_currency"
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
  /** OSM opening_hours rule of the place; null or absent when unknown. */
  opening_hours?: string | null;
  /** [min_lon, min_lat, max_lon, max_lat] of an area place (a city); absent for points and older rows. */
  bbox?: Bbox;
}

/** [min_lon, min_lat, max_lon, max_lat]. */
export type Bbox = [number, number, number, number];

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
  /** The date a member confirmed the place is open; it counts only while the stop is on that date. */
  hours_confirmed_for?: string | null;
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
  /** The lodging (where the night is spent) the day belongs to; null when none. */
  lodging_id?: string | null;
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

/** A place to sleep (hotel, hostel, campsite) shared by one or more days, with them joined from the local store. */
export interface Lodging {
  id: string;
  trip_id: string;
  place_id: string;
  place: PlaceBrief;
  booking_id: string | null;
  notes: string | null;
  version: number;
  /** Live days that sleep here, in trip order. */
  days: Day[];
}

/** Locale-aware label maps: enumerable getters over the common catalog (Object.keys lists the values). */
function labels<K extends string>(prefix: string, keys: readonly K[]): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const key of keys) {
    Object.defineProperty(out, key, { enumerable: true, get: () => i18n.t(`common:${prefix}.${key}` as string) });
  }
  return out;
}

export const STYLE_LABEL = labels<TravelStyle>("style", ["road_trip", "backpacking", "city_trip"]);

export const VEHICLE_LABEL = labels<VehicleProfile>("vehicle", ["car", "camper", "ev", "motorbike"]);

/** "May 1 – May 8, 2027" / "1. Mai – 8. Mai 2027" in the active language; dates are plain YYYY-MM-DD. */
export function formatDateRange(
  start: string | null,
  end: string | null,
): string | null {
  return currentFormatters().formatDateRange(start, end);
}

export function formatDailyBudget(
  minor: number | null,
  currency: string | null,
): string | null {
  if (minor === null || !currency) return null;
  const amount = currentFormatters().formatCurrency(fromMinor(minor, currency), currency);
  return i18n.t("common:perDay", { amount });
}

export type StopKind = "sight" | "food" | "sleep" | "fuel" | "charging" | "transport" | "other";

export const STOP_KINDS: StopKind[] = ["sight", "food", "sleep", "fuel", "charging", "transport", "other"];

export const STOP_KIND_LABEL = labels<StopKind>("stopKind", STOP_KINDS);

export interface PlaceResult {
  id: string;
  name: string;
  /** Set when `name` is only the category label of an unnamed place; a cache keeps the name empty. */
  unnamed?: boolean;
  longitude: number;
  latitude: number;
  address: string | null;
  country_code: string;
  timezone: string | null;
  category: string | null;
  /** The geocoder's area of the place, when it has one. */
  bbox?: Bbox | null;
}

/** A result of GET /api/places/accommodation: a place plus what kind of lodging it is. */
export interface AccommodationResult extends PlaceResult {
  kind: string;
}

/**
 * `bbox` (the anchor's area) biases the search to that city; omitted, the search is as before.
 * `scope` "settlement" restricts results to cities and areas. The key holds the UI language (the
 * server localises names), so callers re-render on language change (useTranslation).
 */
export function placeSearchQuery(
  q: string,
  near: [number, number] | null,
  bbox: Bbox | null = null,
  scope: "settlement" | null = null,
) {
  const params = new URLSearchParams({ q });
  if (near) params.set("near", `${near[0]},${near[1]}`);
  if (bbox) params.set("bbox", bbox.join(","));
  if (scope) params.set("scope", scope);
  return queryOptions({
    queryKey: ["places", "search", i18n.language, q, near, bbox?.join(",") ?? "", scope ?? ""],
    queryFn: async () => (await apiFetch<PlaceResult[]>(`/places/search?${params}`)).map(withPlaceName),
    staleTime: 60_000,
  });
}

/**
 * Lodging search by name (hotels, hostels, campsites, plus addresses). `near` is the search
 * centre; `bbox` (city trips) limits the results to the stay's area.
 */
export function accommodationSearchQuery(q: string, near: [number, number], bbox: Bbox | null = null) {
  const params = new URLSearchParams({ q, near: `${near[0]},${near[1]}` });
  if (bbox) params.set("bbox", bbox.join(","));
  return queryOptions({
    queryKey: ["places", "accommodation", i18n.language, q, near, bbox?.join(",") ?? ""],
    queryFn: async () => (await apiFetch<AccommodationResult[]>(`/places/accommodation?${params}`)).map(withPlaceName),
    staleTime: 60_000,
  });
}

export interface StopPatch {
  position?: number;
  kind?: StopKind;
  planned_arrival?: string | null;
  planned_departure?: string | null;
  notes?: string | null;
  hours_confirmed_for?: string | null;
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
  /** Metres of unpaved road on the leg; null when unknown. */
  unpaved_m?: number | null;
  /** The leg crosses a ferry; null when unknown. */
  has_ferry?: boolean | null;
  /** Low-emission zones the route crosses (snapshot); null = unknown, [] = none. */
  low_emission_zones?: LezZone[] | null;
}

/** A low-emission zone on a driving leg, as stored when the leg was computed. */
export interface LezZone {
  osm_ref: string;
  name: string | null;
  country_code: string;
  website: string | null;
}

/**
 * A leg between the trip origin and a stop, kept apart from `Leg` (stop to stop): `start` runs from
 * the origin to `stop_id` (the first stop), `end` from `stop_id` (the last stop) back to the origin.
 */
export interface OriginLeg {
  id?: string;
  origin_end: "start" | "end";
  stop_id: string;
  mode: string | null;
  distance_m: number | null;
  duration_s: number | null;
  /** [lon, lat] pairs along the road. */
  geometry: [number, number][] | null;
  /** Metres of unpaved road; null when unknown. */
  unpaved_m?: number | null;
  /** The leg crosses a ferry; null when unknown. */
  has_ferry?: boolean | null;
  /** Countries the route crosses (tolls, vignettes). */
  toll_countries?: string[];
  /** Low-emission zones the route crosses (snapshot); null = unknown, [] = none. */
  low_emission_zones?: LezZone[] | null;
}

export type IssueCode =
  | "drive_time_exceeded"
  | "day_overfull"
  | "closed"
  | "closes_during_visit"
  | "closed_all_day"
  | "no_overnight"
  | "ev_range"
  | "budget"
  | "unresolved_place"
  | "stop_outside_presence"
  | "unpaved_road"
  | "ferry_on_leg"
  | "driving_after_dark"
  | "low_emission_zone"
  | "weather";

export interface Issue {
  severity: "error" | "warning";
  day_id: string | null;
  stop_id: string | null;
  code: IssueCode;
  message: string;
  /** Values behind `message`; the UI words the text from code + params. */
  params?: Record<string, string | number | string[] | { name: string; country_code: string }[]>;
}

/** The warnings as the query returns them; `fromCache` is set when it is the stored copy, not a fresh answer. */
export type CachedIssues = Issue[] & { fromCache?: boolean; requestedAt?: number };

const feasibilityMetaKey = (tripId: string) => `feasibility:${tripId}`;

/**
 * Server-computed warnings. Every successful fetch is kept (best effort) in the Dexie `meta` table;
 * when the request fails because the network is unreachable, the stored list answers (flagged
 * `fromCache`). A server answer (ApiError) is never replaced by stale data.
 */
export function feasibilityQuery(tripId: string) {
  return queryOptions({
    queryKey: ["trips", tripId, "feasibility"],
    queryFn: async (): Promise<CachedIssues> => {
      const key = feasibilityMetaKey(tripId);
      const requestedAt = Date.now(); // `requestedAt`: when the request started, so a response that was in flight during a sync is recognisable
      try {
        const data = await apiFetch<Issue[]>(`/trips/${tripId}/feasibility`);
        await db.setMeta(key, data).catch(() => undefined); // storage unavailable: the fresh answer still counts
        return Object.assign(data, { requestedAt });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        const stored = await db.getMeta<Issue[]>(key).catch(() => undefined);
        if (stored) return Object.assign([...stored], { fromCache: true });
        throw error;
      }
    },
    networkMode: "always",
  });
}

export function recomputeLegs(tripId: string): Promise<Leg[]> {
  return apiFetch<Leg[]>(`/trips/${tripId}/legs/recompute`, { method: "POST" });
}

/** Pairwise travel times between a day's stops (and an optional start place), from the routing provider. */
export interface TravelMatrix {
  profile: string;
  /** The start place id first (when one was sent), then the stop ids in request order. */
  point_ids: string[];
  /** Seconds from point i to point j; null = unreachable. */
  durations_s: (number | null)[][];
}

export function fetchTravelMatrix(tripId: string, dayId: string, stopIds: string[], startPlaceId: string | null): Promise<TravelMatrix> {
  return apiFetch<TravelMatrix>(`/trips/${tripId}/days/${dayId}/travel-matrix`, {
    method: "POST",
    body: JSON.stringify({ stop_ids: stopIds, ...(startPlaceId ? { start_place_id: startPlaceId } : {}) }),
  });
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

/** Where to cut a too-long drive day and places to sleep there (editors, road trips; online only). */
export function fetchOvernightSuggestions(tripId: string, dayId: string): Promise<OvernightSuggestions> {
  return apiFetch<OvernightSuggestions>(`/trips/${tripId}/days/${dayId}/overnight-suggestions`, { method: "POST" });
}
