import { describe, expect, it } from "vitest";
import { zonedToUtc } from "./localTime";

describe("zonedToUtc", () => {
  it("converts Hamburg summer time to UTC", () => {
    expect(zonedToUtc("2027-06-01", "18:40", "Europe/Berlin")).toBe("2027-06-01T16:40:00.000Z");
  });

  it("converts Shanghai (no DST) the next day to UTC", () => {
    expect(zonedToUtc("2027-06-02", "10:55", "Asia/Shanghai")).toBe("2027-06-02T02:55:00.000Z");
  });

  it("uses the winter offset after the autumn change", () => {
    expect(zonedToUtc("2027-10-31", "12:00", "Europe/Berlin")).toBe("2027-10-31T11:00:00.000Z");
    expect(zonedToUtc("2027-10-30", "12:00", "Europe/Berlin")).toBe("2027-10-30T10:00:00.000Z");
  });

  it("is right just after the spring-forward gap", () => {
    expect(zonedToUtc("2027-03-28", "03:30", "Europe/Berlin")).toBe("2027-03-28T01:30:00.000Z");
    expect(zonedToUtc("2027-03-28", "01:30", "Europe/Berlin")).toBe("2027-03-28T00:30:00.000Z");
  });

  it("handles a zone behind UTC with a DST change", () => {
    expect(zonedToUtc("2027-03-14", "12:00", "America/New_York")).toBe("2027-03-14T16:00:00.000Z");
    expect(zonedToUtc("2027-03-13", "12:00", "America/New_York")).toBe("2027-03-13T17:00:00.000Z");
  });

  it("falls back to the device zone for an unknown zone and rejects malformed input", () => {
    expect(zonedToUtc("2027-06-01", "18:40", null)).toBe(new Date(2027, 5, 1, 18, 40).toISOString());
    expect(zonedToUtc("2027-06-01", "18:40", "Nowhere/Land")).toBe(new Date(2027, 5, 1, 18, 40).toISOString());
    expect(zonedToUtc("", "18:40", "Europe/Berlin")).toBeNull();
    expect(zonedToUtc("2027-06-01", "", "Europe/Berlin")).toBeNull();
  });
});
