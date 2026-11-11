import type { MapMarker } from "../map/TripMap";

/**
 * Merges marker lists for the map. Markers are keyed by their id (the place id for search and
 * charger results, the stop id for itinerary stops); a repeated id is dropped, the first list wins.
 */
export function mergeMarkers(...lists: MapMarker[][]): MapMarker[] {
  const seen = new Set<string>();
  const merged: MapMarker[] = [];
  for (const marker of lists.flat()) {
    if (seen.has(marker.id)) continue;
    seen.add(marker.id);
    merged.push(marker);
  }
  return merged;
}
