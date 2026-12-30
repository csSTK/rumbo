import { i18n } from "../../shared/i18n";
import type { MapMarker, RouteLine } from "../map/TripMap";

/** The parts of a place the origin helpers read; the synced place and the shared payload both fit. */
export interface OriginPoint {
  id?: string;
  name: string;
  longitude: number;
  latitude: number;
}
/** A day with the stops it holds. */
export interface OriginDay {
  stops: { id: string; place: { longitude: number; latitude: number } }[];
}
/** An origin leg: synced (`OriginLeg`) or from a share link. */
export interface OriginLegLike {
  origin_end: "start" | "end";
  stop_id: string;
  geometry: [number, number][] | null;
}

/** Origin legs that belong to the shown part of the trip: all of them in the overview, else those at the selected day's stops. */
function shownLegs(day: OriginDay | null, legs: OriginLegLike[]): OriginLegLike[] {
  if (!day) return legs;
  const ids = new Set(day.stops.map((s) => s.id));
  return legs.filter((l) => ids.has(l.stop_id));
}

/** A transport line's ends; the map's transport lines (`TransportLine`) fit. */
export interface OriginTransportLike {
  from: [number, number];
  to: [number, number];
}

/** Whether a transport line starts or ends at the origin place (same coordinates as the place). */
function touchesOrigin(line: OriginTransportLike, origin: OriginPoint): boolean {
  const at = (p: [number, number]) => p[0] === origin.longitude && p[1] === origin.latitude;
  return at(line.from) || at(line.to);
}

/**
 * The home pin; shown in the overview, and on a day that starts or ends the trip or whose transport
 * (`transport`, the day's lines) starts or ends at the origin. Id-prefixed so it never clashes with a stop or place id.
 */
export function homeMarkers(origin: OriginPoint | null, day: OriginDay | null, legs: OriginLegLike[], transport: OriginTransportLike[] = []): MapMarker[] {
  if (!origin) return [];
  if (day && shownLegs(day, legs).length === 0 && !transport.some((line) => touchesOrigin(line, origin))) return [];
  return [
    {
      id: `home-${origin.id ?? "origin"}`,
      name: i18n.t("trips:origin.marker", { place: origin.name }),
      lngLat: [origin.longitude, origin.latitude],
      destination: false,
      home: true,
    },
  ];
}

/** Route lines of the origin legs: the road geometry, or a dashed straight line when the route is unknown. */
export function originRoutes(days: OriginDay[], day: OriginDay | null, legs: OriginLegLike[], origin: OriginPoint | null): RouteLine[] {
  if (!origin) return [];
  const stops = new Map(days.flatMap((d) => d.stops.map((s): [string, [number, number]] => [s.id, [s.place.longitude, s.place.latitude]])));
  const home: [number, number] = [origin.longitude, origin.latitude];
  return shownLegs(day, legs).flatMap((leg): RouteLine[] => {
    const id = `origin-${leg.origin_end}-${leg.stop_id}`;
    if (leg.geometry && leg.geometry.length >= 2) return [{ id, coordinates: leg.geometry, computed: true }];
    const stop = stops.get(leg.stop_id);
    if (!stop) return [];
    return [{ id, coordinates: leg.origin_end === "start" ? [home, stop] : [stop, home], computed: false }];
  });
}
