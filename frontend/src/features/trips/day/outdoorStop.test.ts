import { describe, expect, it } from "vitest";
import { isOutdoorStop, OUTDOOR_CATEGORIES } from "./outdoorStop";

describe("isOutdoorStop", () => {
  it.each([
    ["park", "sight"],
    ["viewpoint", "sight"],
    ["beach", "sight"],
    ["hiking", "other"],
    ["trailhead", "other"],
    ["Nature-Reserve", "sight"],
  ])("treats category %s of kind %s as outdoor", (category, kind) => {
    expect(isOutdoorStop({ category, kind })).toBe(true);
  });

  it.each([
    ["museum", "sight"],
    ["restaurant", "food"],
    ["cafe", "food"],
    [null, "sight"],
    ["camp_site", "sleep"],
    ["park", "sleep"],
    ["train_station", "transport"],
    ["park", null],
  ])("treats category %s of kind %s as not outdoor", (category, kind) => {
    expect(isOutdoorStop({ category, kind })).toBe(false);
  });

  it("lists the categories it recognises", () => {
    expect(OUTDOOR_CATEGORIES).toEqual(expect.arrayContaining(["park", "viewpoint", "beach", "peak"]));
    expect(OUTDOOR_CATEGORIES).not.toContain("museum");
  });
});
