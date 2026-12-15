import type { StopKind } from "../api";

/**
 * Place categories (geocoder/OSM, lower case, `_` separated, as `stopKindFromPlace` normalises them)
 * that describe an outdoor place: parks and gardens, nature, viewpoints and beaches, peaks and
 * trails, playgrounds and picnic spots. Indoor categories (museum, gallery, restaurant, cafe) and
 * sleep, fuel, charging and transport categories are not in the list.
 */
export const OUTDOOR_CATEGORIES: readonly string[] = [
  "park",
  "garden",
  "nature_reserve",
  "viewpoint",
  "beach",
  "peak",
  "hiking",
  "trailhead",
  "playground",
  "picnic_site",
  "waterfall",
];

/** Stop kinds an outdoor place can have. Sleep, transport, fuel, charging and food stops never count. */
const OUTDOOR_KINDS: readonly StopKind[] = ["sight", "other"];

/**
 * Whether a stop is an outdoor place for the rainy-day hint: its place category is in
 * `OUTDOOR_CATEGORIES` and its kind is `sight` or `other`. An unknown, missing or unlisted category,
 * or a missing kind, is not outdoor.
 */
export function isOutdoorStop(stop: { category: string | null; kind: string | null }): boolean {
  const key = stop.category?.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!key || !OUTDOOR_CATEGORIES.includes(key)) return false;
  return OUTDOOR_KINDS.includes(stop.kind as StopKind);
}
