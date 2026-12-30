import { i18n } from "../../shared/i18n";
import type { MapMarker } from "../map/TripMap";
import type { Lodging, Stay } from "./api";

/**
 * Merges marker lists for the map. Markers are keyed by their id (the place id for search and
 * charger results, the stop id for itinerary stops); a repeated id is dropped, the first list wins. A wishlist
 * pin is also dropped when another marker sits at its place: the itinerary (or a search result) wins.
 * A POI-style dot (search, Explore, charger and poll-option markers, all `poi`) is dropped when a stop marker
 * already shows the same `placeId`. Poll options are treated like any other POI dot (simplest rule: the stop
 * marker wins; the option stays in the poll card).
 */
export function mergeMarkers(...lists: MapMarker[][]): MapMarker[] {
  const seen = new Set<string>();
  const merged: MapMarker[] = [];
  const all = lists.flat();
  const taken = new Set(all.filter((m) => !m.wish).map((m) => m.lngLat.join(",")));
  const stopPlaces = new Set(all.filter((m) => m.placeId && !m.poi && !m.wish).map((m) => m.placeId));
  for (const marker of all) {
    if (marker.poi && marker.placeId && stopPlaces.has(marker.placeId)) continue;
    if (seen.has(marker.id) || (marker.wish && taken.has(marker.lngLat.join(",")))) continue;
    seen.add(marker.id);
    merged.push(marker);
  }
  return merged;
}

/**
 * One marker per stay (the place the nights are spent at); the id is prefixed so it never clashes with a stop or place id.
 * With `onSelect` the markers are buttons that report their stay id; without it they stay display-only.
 */
export function stayMarkers(stays: Stay[], activeId: string | null = null, onSelect?: (stayId: string) => void): MapMarker[] {
  return stays.map((s) => ({
    id: `stay-${s.id}`,
    name: i18n.t("day:stay.markerName", { place: s.place.name, count: s.nights }),
    lngLat: [s.place.longitude, s.place.latitude],
    destination: false,
    stay: true,
    ...(s.id === activeId ? { active: true } : {}),
    ...(onSelect ? { onSelect: () => onSelect(s.id) } : {}),
  }));
}

/** One marker per lodging at its place (a sleep marker); the id is prefixed so it never clashes with a stop, stay or place id. */
export function lodgingMarkers(lodgings: Lodging[]): MapMarker[] {
  return lodgings.map((l) => ({
    id: `lodging-${l.id}`,
    name: l.place.name,
    lngLat: [l.place.longitude, l.place.latitude],
    destination: false,
    lodging: true,
  }));
}
