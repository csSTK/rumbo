import type { MapMarker, RouteLine } from "../map/TripMap";
import type { Day, Leg } from "./api";
import { legsForDay } from "./day/stats";

/** Markers for one day, or the whole trip when `day` is null. Destination = overnight or last stop. */
export function markersFor(days: Day[], day: Day | null): MapMarker[] {
  const shown = day ? [day] : days;
  const markers = shown.flatMap((d, i) =>
    d.stops.map((s, j): MapMarker => {
      const last = j === d.stops.length - 1;
      const destination = day
        ? d.overnight_stop_id
          ? s.id === d.overnight_stop_id
          : last
        : i === shown.length - 1 && last;
      return {
        id: s.id,
        placeId: s.place.id,
        name: s.place.name,
        lngLat: [s.place.longitude, s.place.latitude],
        destination,
      };
    }),
  );
  return markers;
}

export const NO_LEGS: Leg[] = [];

/** Route lines for the shown legs: the road geometry, or a dashed straight line when unrouted. */
export function routesFor(days: Day[], day: Day | null, legs: Leg[]): RouteLine[] {
  const coords = new Map(
    days.flatMap((d) => d.stops.map((s): [string, [number, number]] => [s.id, [s.place.longitude, s.place.latitude]])),
  );
  return legsForDay(days, day, legs).flatMap((leg): RouteLine[] => {
    const id = `${leg.from_stop_id}>${leg.to_stop_id}`;
    if (leg.status === "computed" && leg.geometry && leg.geometry.length >= 2) {
      return [{ id, coordinates: leg.geometry, computed: true }];
    }
    const from = coords.get(leg.from_stop_id);
    const to = coords.get(leg.to_stop_id);
    // Without a vehicle there is nothing to route; draw no line rather than a made-up one.
    if (leg.status === "not_applicable" || !from || !to) return [];
    return [{ id, coordinates: [from, to], computed: false }];
  });
}

/** The lines an offline map download samples: routed geometry only, never a straight placeholder (it could cross an ocean). */
export function corridorRoutes(routes: RouteLine[]): RouteLine[] {
  return routes.filter((r) => r.computed);
}
