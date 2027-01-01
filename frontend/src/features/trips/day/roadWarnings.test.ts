import { describe, expect, it } from "vitest";
import type { Issue } from "../api";
import { withoutRoadWarnings } from "./roadWarnings";

const issue = (code: string): Issue => ({ severity: "warning", day_id: "d1", stop_id: null, code, message: "", params: {} }) as unknown as Issue;
const all = [issue("unpaved_road"), issue("ferry_on_leg"), issue("drive_time_exceeded")];

describe("withoutRoadWarnings", () => {
  it("drops unpaved_road and ferry_on_leg on city trips", () => {
    expect(withoutRoadWarnings(all, "city_trip").map((i) => i.code)).toEqual(["drive_time_exceeded"]);
  });
  it("keeps them on road and backpacking trips", () => {
    expect(withoutRoadWarnings(all, "road_trip")).toHaveLength(3);
    expect(withoutRoadWarnings(all, "backpacking")).toHaveLength(3);
    expect(withoutRoadWarnings(all, undefined)).toHaveLength(3);
  });
});
