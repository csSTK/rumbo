import { describe, expect, it } from "vitest";
import type { DayWeather } from "./api";
import { isInRainWindow, isRainyForecast } from "./rainyDay";

const row = (over: Partial<DayWeather> = {}): DayWeather => ({
  day_id: "d1",
  date: "2026-12-12",
  weather_code: 0,
  temp_max: 8,
  temp_min: 2,
  precipitation_mm: 0,
  precipitation_probability: 10,
  wind_gusts_kmh: 20,
  location_name: "Porto",
  ...over,
});

describe("isRainyForecast", () => {
  it.each([
    ["probability 59 and 4.9 mm", row({ precipitation_probability: 59, precipitation_mm: 4.9 }), false],
    ["probability 60", row({ precipitation_probability: 60, precipitation_mm: 0 }), true],
    ["5.0 mm", row({ precipitation_probability: 10, precipitation_mm: 5 }), true],
    ["code 61 (rain)", row({ weather_code: 61 }), true],
    ["code 71 (snow)", row({ weather_code: 71 }), true],
    ["code 95 (thunder)", row({ weather_code: 95 }), true],
    ["code 51 (drizzle) alone", row({ weather_code: 51 }), false],
    ["code 3 (overcast)", row({ weather_code: 3 }), false],
  ])("%s -> %s", (_name, day, expected) => {
    expect(isRainyForecast(day)).toBe(expected);
  });

  it("is false without a forecast row", () => {
    expect(isRainyForecast(undefined)).toBe(false);
  });

  it("is false when all three values are null", () => {
    expect(
      isRainyForecast(
        row({ weather_code: null, precipitation_mm: null, precipitation_probability: null }),
      ),
    ).toBe(false);
  });
});

describe("isInRainWindow", () => {
  it("is true for today and tomorrow", () => {
    expect(isInRainWindow("2026-12-11", "2026-12-11")).toBe(true);
    expect(isInRainWindow("2026-12-12", "2026-12-11")).toBe(true);
  });

  it("is false for yesterday and the day after tomorrow", () => {
    expect(isInRainWindow("2026-12-10", "2026-12-11")).toBe(false);
    expect(isInRainWindow("2026-12-13", "2026-12-11")).toBe(false);
  });

  it("counts tomorrow across a month and a year boundary", () => {
    expect(isInRainWindow("2027-01-01", "2026-12-31")).toBe(true);
    expect(isInRainWindow("2027-01-02", "2026-12-31")).toBe(false);
  });
});
