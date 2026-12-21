import i18next, { type TFunction } from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import { dayName } from "./dayName";

beforeAll(async () => {
  await i18next.init({ lng: "en", resources: { en: { day: { sheet: { day: "Day {{n}}" } } } }, ns: ["day"], defaultNS: "day" });
});

describe("dayName", () => {
  const t = i18next.getFixedT("en", "day") as TFunction<"day">;

  it("returns the trimmed title of a titled day", () => {
    expect(dayName(t, "  Arrive in Porto ", 1)).toBe("Arrive in Porto");
  });

  it("falls back to Day N without a title, or with a blank one", () => {
    expect(dayName(t, null, 3)).toBe("Day 3");
    expect(dayName(t, undefined, 3)).toBe("Day 3");
    expect(dayName(t, "   ", 3)).toBe("Day 3");
  });
});
