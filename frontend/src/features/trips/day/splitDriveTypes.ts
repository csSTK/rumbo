import type { Bbox } from "../api";

/** Hand-written mirror of OvernightSuggestionsOut (backend/src/rumbo/planner/schemas.py), the answer of POST /api/trips/{id}/days/{day_id}/overnight-suggestions. */

/** A cached place as the API sends it (pois/schemas.py PlaceOut); structurally a PlaceResult. */
export interface OvernightPlace {
  id: string;
  name: string;
  longitude: number;
  latitude: number;
  address: string | null;
  country_code: string;
  timezone: string;
  category: string | null;
  bbox?: Bbox | null;
}

/** Tri-state OSM services of a candidate (null = unknown). */
export type OvernightServices = Record<string, boolean | string | number | null>;

export interface OvernightCandidate {
  place: OvernightPlace;
  category: string;
  distance_m: number;
  services: OvernightServices | null;
  has_charger_nearby: boolean;
}

/** One extra night of the split day. */
export interface OvernightNight {
  /** 1-based; night k ends part k. */
  index: number;
  longitude: number;
  latitude: number;
  /** Drive minutes of the part that ends at this night. */
  drive_minutes: number;
  /** Stops reached on that drive. */
  stop_ids: string[];
  candidates: OvernightCandidate[];
}

export interface OvernightSuggestions {
  travel_style: string;
  limit_minutes: number;
  total_minutes: number;
  nights: OvernightNight[];
  /** The drive after the last night. */
  last_part_minutes: number;
  last_part_stop_ids: string[];
}
