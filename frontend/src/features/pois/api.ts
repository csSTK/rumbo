import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../../shared/api/apiFetch";
import type { PlaceResult, StopKind } from "../trips/api";

export type PoiCategory = "campsite" | "fuel" | "charging";

export const POI_CATEGORIES: PoiCategory[] = ["campsite", "fuel", "charging"];

export const POI_CHIP_LABEL: Record<PoiCategory, string> = {
  campsite: "Campsites",
  fuel: "Fuel",
  charging: "Chargers",
};

/** The stop kind a POI category becomes when added to a day. */
export const POI_STOP_KIND: Record<PoiCategory, StopKind> = {
  campsite: "sleep",
  fuel: "fuel",
  charging: "charging",
};

export interface Poi extends PlaceResult {
  opening_hours: string | null;
  details: Record<string, string>;
}

function categoryParams(params: URLSearchParams, categories: PoiCategory[]) {
  for (const c of categories) params.append("category", c);
}

export function poiNearbyQuery(near: [number, number], categories: PoiCategory[]) {
  const params = new URLSearchParams({ near: `${near[0]},${near[1]}` });
  categoryParams(params, categories);
  return queryOptions({
    queryKey: ["pois", "nearby", `${near[0]},${near[1]}`, categories],
    queryFn: () => apiFetch<Poi[]>(`/places/nearby?${params}`),
    staleTime: 60_000,
  });
}

export function poiAlongQuery(tripId: string, legId: string, categories: PoiCategory[]) {
  const params = new URLSearchParams({ leg_id: legId });
  categoryParams(params, categories);
  return queryOptions({
    queryKey: ["pois", "along", tripId, legId, categories],
    queryFn: () => apiFetch<Poi[]>(`/trips/${tripId}/pois?${params}`),
    staleTime: 60_000,
  });
}

export interface Charger extends Poi {
  distance_from_route_m: number;
}

export interface ChargingTarget {
  distance_km: number;
  longitude: number;
  latitude: number;
  chargers: Charger[];
}

export interface ChargingSuggestions {
  ev_range_km: number;
  targets: ChargingTarget[];
}

export function chargingSuggestionsQuery(tripId: string, legId: string) {
  return queryOptions({
    queryKey: ["pois", "charging", tripId, legId],
    queryFn: () => apiFetch<ChargingSuggestions>(`/trips/${tripId}/legs/${legId}/charging-suggestions`),
    staleTime: 60_000,
    retry: false,
  });
}
