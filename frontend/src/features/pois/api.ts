import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../../shared/api/apiFetch";
import { i18n } from "../../shared/i18n";
import { withPlaceName } from "../../shared/places/placeName";
import type { Bbox, PlaceResult, StopKind, VehicleProfile } from "../trips/api";

export type CityPoiCategory = "sight" | "museum" | "food" | "cafe" | "bar" | "park";
export type CamperPoiCategory = "overnight_parking" | "dump_station";
export type PoiCategory = "campsite" | "fuel" | "charging" | CamperPoiCategory | CityPoiCategory;

/** Road-trip categories offered as chips in the day view. */
export const POI_CATEGORIES: PoiCategory[] = ["campsite", "fuel", "charging"];

/** Road-trip chips of a camper trip: sleep-related first. */
export const CAMPER_POI_CATEGORIES: PoiCategory[] = ["campsite", "overnight_parking", "dump_station", "fuel", "charging"];

/** The chips a trip offers: camper trips also get overnight parking and dump stations. */
export function poiCategoriesFor(profile: VehicleProfile | null | undefined): PoiCategory[] {
  return profile === "camper" ? CAMPER_POI_CATEGORIES : POI_CATEGORIES;
}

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
for (const c of new Set([...CAMPER_POI_CATEGORIES, ...POI_CATEGORIES, ...CITY_POI_CATEGORIES])) {
  Object.defineProperty(POI_CHIP_LABEL, c, { enumerable: true, get: () => i18n.t(`pois:chips.${c}`) });
}

/** Kinds the chat's nearby search can return that no Explore chip offers. */
const LODGING_KINDS = new Set(["hotel", "hostel", "guest_house"]);

/** Label of a place's category in the active language; null for an unknown value. */
export function poiCategoryLabel(category: string | null): string | null {
  if (!category) return null;
  if (LODGING_KINDS.has(category)) return i18n.t(`day:lodging.kind.${category}`);
  return Object.hasOwn(POI_CHIP_LABEL, category) ? POI_CHIP_LABEL[category as PoiCategory] : null;
}

/** The stop kind a POI category becomes when added to a day. */
export const POI_STOP_KIND: Record<PoiCategory, StopKind> = {
  campsite: "sleep",
  fuel: "fuel",
  charging: "charging",
  overnight_parking: "sleep",
  dump_station: "other",
  sight: "sight",
  museum: "sight",
  food: "food",
  cafe: "food",
  bar: "food",
  park: "sight",
};

/** Camper services of a POI; null = unknown. */
export interface PoiServices {
  water: boolean | null;
  dump_grey: boolean | null;
  dump_black: boolean | null;
  power: boolean | null;
  toilets: boolean | null;
  showers: boolean | null;
  fee: boolean | null;
  max_stay: string | null;
  website: string | null;
}

export interface Poi extends PlaceResult {
  opening_hours: string | null;
  details: Record<string, string>;
  services?: PoiServices | null;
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
    queryKey: ["pois", "nearby", `${near[0]},${near[1]}`, categories, String(radiusKm ?? ""), bbox?.join(",") ?? "", i18n.language],
    queryFn: async () => (await apiFetch<Poi[]>(`/places/nearby?${params}`)).map(withPlaceName),
    staleTime: 60_000,
  });
}

export function poiAlongQuery(tripId: string, legId: string, categories: PoiCategory[]) {
  const params = new URLSearchParams({ leg_id: legId });
  categoryParams(params, categories);
  return queryOptions({
    queryKey: ["pois", "along", tripId, legId, categories, i18n.language],
    queryFn: async () => (await apiFetch<Poi[]>(`/trips/${tripId}/pois?${params}`)).map(withPlaceName),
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
    queryKey: ["pois", "charging", tripId, legId, i18n.language],
    queryFn: async () => {
      const s = await apiFetch<ChargingSuggestions>(`/trips/${tripId}/legs/${legId}/charging-suggestions`);
      return { ...s, targets: s.targets.map((t) => ({ ...t, chargers: t.chargers.map(withPlaceName) })) };
    },
    staleTime: 60_000,
    retry: false,
  });
}
