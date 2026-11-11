import { i18n } from "../../shared/i18n";
import type { MapMarker } from "../map/TripMap";
import type { Stay } from "./api";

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

/** One marker per stay (the place the nights are spent at); the id is prefixed so it never clashes with a stop or place id. */
export function stayMarkers(stays: Stay[]): MapMarker[] {
  return stays.map((s) => ({
    id: `stay-${s.id}`,
    name: i18n.t("day:stay.markerName", { place: s.place.name, count: s.nights }),
    lngLat: [s.place.longitude, s.place.latitude],
    destination: false,
    stay: true,
  }));
}
