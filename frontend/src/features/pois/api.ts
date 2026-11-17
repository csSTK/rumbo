import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../../shared/api/apiFetch";
import { i18n } from "../../shared/i18n";
import type { Bbox, PlaceResult, StopKind } from "../trips/api";

export type CityPoiCategory = "sight" | "museum" | "food" | "cafe" | "bar" | "park";
export type PoiCategory = "campsite" | "fuel" | "charging" | CityPoiCategory;

/** Road-trip categories offered as chips in the day view. */
export const POI_CATEGORIES: PoiCategory[] = ["campsite", "fuel", "charging"];

/** City-trip categories (the backend accepts them on the same endpoints). */
export const CITY_POI_CATEGORIES: CityPoiCategory[] = [
  "sight",
  "museum",
  "food",
  "cafe",
  "bar",
  "park",
];

/** Chip label per category, in the active language (read on render; the component must use useTranslation). */
export const POI_CHIP_LABEL = {} as Record<PoiCategory, string>;
for (const c of [...POI_CATEGORIES, ...CITY_POI_CATEGORIES]) {
  Object.defineProperty(POI_CHIP_LABEL, c, { enumerable: true, get: () => i18n.t(`pois:chips.${c}`) });
}

/** The stop kind a POI category becomes when added to a day. */
export const POI_STOP_KIND: Record<PoiCategory, StopKind> = {
  campsite: "sleep",
  fuel: "fuel",
  charging: "charging",
  sight: "sight",
  museum: "sight",
  food: "food",
  cafe: "food",
  bar: "food",
  park: "sight",
};

export interface Poi extends PlaceResult {
  opening_hours: string | null;
  details: Record<string, string>;
}

function categoryParams(params: URLSearchParams, categories: PoiCategory[]) {
  for (const c of categories) params.append("category", c);
}

/** `radiusKm` narrows the search (city trips walk 1.5 km); omitted, the backend's road-trip default applies. */
export function poiNearbyQuery(
  near: [number, number],
  categories: PoiCategory[],
  radiusKm?: number,
  bbox: Bbox | null = null,
) {
  const params = new URLSearchParams({ near: `${near[0]},${near[1]}` });
  categoryParams(params, categories);
  if (radiusKm !== undefined) params.set("radius_km", String(radiusKm));
  if (bbox) params.set("bbox", bbox.join(","));
  return queryOptions({
    queryKey: ["pois", "nearby", `${near[0]},${near[1]}`, categories, String(radiusKm ?? ""), bbox?.join(",") ?? ""],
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
