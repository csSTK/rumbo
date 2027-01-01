import type { Issue } from "../api";

const ROAD_CODES = new Set<string>(["unpaved_road", "ferry_on_leg"]);

/** City trips have walking legs only: the road warnings (unpaved road, ferry) never apply there. */
export function withoutRoadWarnings<T extends Issue>(issues: T[], travelStyle: string | null | undefined): T[] {
  return travelStyle === "city_trip" ? issues.filter((i) => !ROAD_CODES.has(i.code)) : issues;
}
