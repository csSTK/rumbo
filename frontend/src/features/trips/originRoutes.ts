import { i18n } from "../../shared/i18n";
import type { MapMarker, RouteLine } from "../map/TripMap";
import type { Day, OriginLeg, PlaceBrief } from "./api";

/** Origin legs that belong to the shown part of the trip: all of them in the overview, else those at the selected day's stops. */
function shownLegs(days: Day[], day: Day | null, legs: OriginLeg[]): OriginLeg[] {
  if (!day) return legs;
  const ids = new Set(day.stops.map((s) => s.id));
  return legs.filter((l) => ids.has(l.stop_id));
}

/** The home pin; shown in the overview, and on a day that starts or ends the trip. Id-prefixed so it never clashes with a stop or place id. */
export function homeMarkers(origin: PlaceBrief | null, days: Day[], day: Day | null, legs: OriginLeg[]): MapMarker[] {
  if (!origin) return [];
  if (day && shownLegs(days, day, legs).length === 0) return [];
  return [
    {
      id: `home-${origin.id}`,
      name: i18n.t("trips:origin.marker", { place: origin.name }),
      lngLat: [origin.longitude, origin.latitude],
      destination: false,
      home: true,
    },
  ];
}

/** Route lines of the origin legs: the road geometry, or a dashed straight line when the route is unknown. */
export function originRoutes(days: Day[], day: Day | null, legs: OriginLeg[], origin: PlaceBrief | null): RouteLine[] {
  if (!origin) return [];
  const stops = new Map(days.flatMap((d) => d.stops.map((s): [string, [number, number]] => [s.id, [s.place.longitude, s.place.latitude]])));
  const home: [number, number] = [origin.longitude, origin.latitude];
  return shownLegs(days, day, legs).flatMap((leg): RouteLine[] => {
    const id = `origin-${leg.origin_end}-${leg.stop_id}`;
    if (leg.geometry && leg.geometry.length >= 2) return [{ id, coordinates: leg.geometry, computed: true }];
    const stop = stops.get(leg.stop_id);
    if (!stop) return [];
    return [{ id, coordinates: leg.origin_end === "start" ? [home, stop] : [stop, home], computed: false }];
  });
}
