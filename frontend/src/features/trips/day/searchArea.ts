import type { Bbox, PlaceBrief } from "../api";
import { cityBox } from "../cityFit";

/** A box whose longer side is under this is a neighbourhood, not a city. */
const MIN_CITY_KM = 10;
/** Half the side of the area around a place whose own box is too small (20 km, within the server's 30 km cap). */
const MIN_AREA_HALF_KM = 10;
const KM_PER_DEG = 111.32;
/** The server's stop search drops a box with a side over this (`MAX_EXPLORE_BBOX_KM`). */
const MAX_SERVER_KM = 30;

/** Whether the point lies in the box; a box with west > east crosses the antimeridian. */
export function inBbox([west, south, east, north]: Bbox, [lng, lat]: [number, number]): boolean {
  if (lat < south || lat > north) return false;
  return west <= east ? lng >= west && lng <= east : lng >= west || lng <= east;
}

const lngScale = (lat: number) => Math.max(Math.cos((lat * Math.PI) / 180), 0.01);

/** East-west and north-south extent in km, measured like the server does. */
function spanKm([west, south, east, north]: Bbox): [number, number] {
  const width = (east >= west ? east - west : east + 360 - west) * KM_PER_DEG * lngScale((south + north) / 2);
  return [width, (north - south) * KM_PER_DEG];
}

const isCitySized = (box: Bbox) => Math.max(...spanKm(box)) >= MIN_CITY_KM;

/** Whether the stop search stays inside this box; an oversized or antimeridian-crossing one is ignored by the server. */
export function limitsSearch(box: Bbox): boolean {
  return box[0] <= box[2] && Math.max(...spanKm(box)) <= MAX_SERVER_KM;
}

function areaAround(place: PlaceBrief): Bbox {
  const dLat = MIN_AREA_HALF_KM / KM_PER_DEG;
  const dLng = dLat / lngScale(place.latitude);
  const wrap = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;
  const round = (v: number) => Math.round(v * 1e5) / 1e5;
  return [
    round(wrap(place.longitude - dLng)),
    round(Math.max(place.latitude - dLat, -90)),
    round(wrap(place.longitude + dLng)),
    round(Math.min(place.latitude + dLat, 90)),
  ];
}

/**
 * The area a city trip searches in: the stay place's box. A neighbourhood-sized box, or none, gives way to
 * the destination's box when that contains the stay (another city's does not), and a box that is still too
 * small to an area around the place. Null (no limit) when neither place has a box.
 */
export function searchArea(stay: PlaceBrief | undefined, destination: PlaceBrief | null): Bbox | null {
  const place = stay ?? destination;
  if (!place) return null;
  // An admin-area box (Hamburg with the North Sea, Beijing) is not the city: `cityBox` says so, and the area around the point replaces it.
  if (place.bbox && cityBox(place.bbox, place.longitude, place.latitude) !== place.bbox) return areaAround(place);
  if (place.bbox && isCitySized(place.bbox)) return place.bbox;
  const outer = destination?.bbox;
  if (outer && isCitySized(outer) && cityBox(outer, destination!.longitude, destination!.latitude) === outer && inBbox(outer, [place.longitude, place.latitude])) return outer;
  return place.bbox || outer ? areaAround(place) : null;
}
