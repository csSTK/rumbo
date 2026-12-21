import { describe, expect, it } from "vitest";
import type { RouteLine } from "../map/TripMap";
import type { JournalTrack } from "../journal/api";
import { dayRoutes } from "./dayRoutes";

const planned: RouteLine[] = [{ id: "s1>s2", coordinates: [[0, 0], [1, 1]], computed: true }];
const origin: RouteLine[] = [{ id: "origin-start-s1", coordinates: [[5, 5], [0, 0]], computed: false }];
const track = (dayId: string): JournalTrack => ({
  id: "t1",
  day_id: dayId,
  point_count: 3,
  source: "gpx",
  created_at: "2026-06-01T00:00:00Z",
  geometry: { type: "LineString", coordinates: [[0, 0], [0.5, 0.7], [1, 1]] },
});

describe("dayRoutes", () => {
  it("replaces the planned legs of the opened day with its track and keeps the origin legs", () => {
    const routes = dayRoutes({ dayId: "d1", planned, origin, track: track("d1") });
    expect(routes.map((r) => r.id)).toEqual(["track-d1", "origin-start-s1"]);
    expect(routes[0]).toEqual({ id: "track-d1", coordinates: [[0, 0], [0.5, 0.7], [1, 1]], computed: true });
  });

  it("keeps the planned legs without a track (loading, offline, error, none)", () => {
    expect(dayRoutes({ dayId: "d1", planned, origin, track: null })).toEqual([...planned, ...origin]);
    expect(dayRoutes({ dayId: "d1", planned, origin, track: undefined })).toEqual([...planned, ...origin]);
  });

  it("ignores a track that belongs to another day", () => {
    expect(dayRoutes({ dayId: "d2", planned, origin, track: track("d1") })).toEqual([...planned, ...origin]);
  });

  it("leaves the overview unchanged", () => {
    expect(dayRoutes({ dayId: null, planned, origin, track: track("d1") })).toEqual([...planned, ...origin]);
  });

  it("ignores a track with fewer than two points", () => {
    const short = { ...track("d1"), geometry: { type: "LineString" as const, coordinates: [[0, 0]] as [number, number][] } };
    expect(dayRoutes({ dayId: "d1", planned, origin, track: short })).toEqual([...planned, ...origin]);
  });
});
