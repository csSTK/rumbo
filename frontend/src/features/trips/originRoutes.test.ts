import { describe, expect, it } from "vitest";
import type { Day, OriginLeg, PlaceBrief } from "./api";
import { homeMarkers, originRoutes } from "./originRoutes";

const origin: PlaceBrief = { id: "h", name: "Hamburg", longitude: 10, latitude: 53.5, country_code: "DE", timezone: null };
const stop = (id: string, lon: number) => ({ id, place: { id: `p${id}`, name: id, longitude: lon, latitude: 40, country_code: "PT", timezone: null } });
const day = (id: string, stops: ReturnType<typeof stop>[]) => ({ id, stops }) as unknown as Day;
const days = [day("d1", [stop("s1", -9)]), day("d2", [stop("s2", -8)])];
const legs: OriginLeg[] = [
  { origin_end: "start", stop_id: "s1", mode: "driving-car", distance_m: 1, duration_s: 1, geometry: [[10, 53.5], [-9, 40]] },
  { origin_end: "end", stop_id: "s2", mode: null, distance_m: null, duration_s: null, geometry: null },
];

describe("origin on the map", () => {
  it("draws both origin legs in the overview, straight and dashed when not routed", () => {
    const routes = originRoutes(days, null, legs, origin);
    expect(routes).toHaveLength(2);
    expect(routes[0]).toMatchObject({ computed: true });
    expect(routes[1]).toEqual({ id: "origin-end-s2", coordinates: [[-8, 40], [10, 53.5]], computed: false });
  });

  it("draws only the legs at the selected day's stops", () => {
    expect(originRoutes(days, days[0], legs, origin).map((r) => r.id)).toEqual(["origin-start-s1"]);
  });

  it("draws nothing without an origin", () => {
    expect(originRoutes(days, null, legs, null)).toEqual([]);
    expect(homeMarkers(null, null, legs)).toEqual([]);
  });

  it("shows the home pin in the overview and on days at the trip ends, not on a middle day", () => {
    expect(homeMarkers(origin, null, [])[0]).toMatchObject({ home: true, lngLat: [10, 53.5] });
    expect(homeMarkers(origin, days[0], legs)).toHaveLength(1);
    expect(homeMarkers(origin, day("d3", [stop("s3", -7)]), legs)).toEqual([]);
  });

  it("shows the home pin on a day whose transport starts or ends at the origin, without origin legs", () => {
    const home: [number, number] = [10, 53.5];
    const flightHome = { from: [-9, 40] as [number, number], to: home };
    const trainAway = { from: [-9, 40] as [number, number], to: [-8, 41] as [number, number] };
    expect(homeMarkers(origin, day("d3", [stop("s3", -7)]), [], [flightHome])).toHaveLength(1);
    expect(homeMarkers(origin, day("d3", [stop("s3", -7)]), [], [trainAway])).toEqual([]);
    expect(homeMarkers(origin, day("d3", [stop("s3", -7)]), [])).toEqual([]);
  });
});

describe("origin helpers with the shared payload shape", () => {
  const shared = { name: "Hamburg", longitude: 10, latitude: 53.5 };
  const sharedDays = [{ stops: [{ id: "s1", place: { longitude: -9, latitude: 40 } }] }];
  it("accepts a place without an id and legs of a share link", () => {
    expect(homeMarkers(shared, null, [])[0]).toMatchObject({ home: true, lngLat: [10, 53.5] });
    const routes = originRoutes(sharedDays, null, [{ origin_end: "start", stop_id: "s1", geometry: null }], shared);
    expect(routes).toEqual([{ id: "origin-start-s1", coordinates: [[10, 53.5], [-9, 40]], computed: false }]);
  });
});
