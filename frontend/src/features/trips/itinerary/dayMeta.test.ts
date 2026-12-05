import { describe, expect, it } from "vitest";
import type { Day, Issue } from "../api";
import { dateAt, dayMeta, dayOfMonth } from "./dayMeta";

const stop = (id: string, arrival: string | null) => ({ id, planned_arrival: arrival }) as unknown as Day["stops"][number];
const day = (stops: Day["stops"] = [], id = "d1") => ({ id, title: null, stops }) as unknown as Day;
const issue = (day_id: string | null, severity: "error" | "warning", message: string) =>
  ({ day_id, severity, code: "budget", message, stop_id: null }) as unknown as Issue;

describe("dayMeta", () => {
  it("counts the stops and takes the arrival of the last timed stop", () => {
    const meta = dayMeta(day([stop("a", "09:00:00"), stop("b", "18:30:00"), stop("c", null)]), [], true);
    expect(meta).toMatchObject({ stops: 3, arrival: "18:30", warning: null, ideas: false });
  });

  it("has no arrival when no stop is timed", () => {
    expect(dayMeta(day([stop("a", null)]), [], true).arrival).toBeNull();
  });

  it("picks the day's first issue, errors before warnings, and ignores other days", () => {
    const issues = [issue("d2", "error", "other day"), issue("d1", "warning", "soft"), issue("d1", "error", "hard")];
    expect(dayMeta(day([stop("a", null)]), issues, true).warning?.message).toBe("hard");
    expect(dayMeta(day([stop("a", null)]), [issue("d1", "warning", "soft")], true).warning?.message).toBe("soft");
    expect(dayMeta(day([stop("a", null)]), [issue("d2", "error", "x")], true).warning).toBeNull();
  });

  it("offers the Ideas chip only on an empty day, and not to viewers", () => {
    expect(dayMeta(day(), [], true).ideas).toBe(true);
    expect(dayMeta(day(), [], false).ideas).toBe(false);
    expect(dayMeta(day([stop("a", null)]), [], true).ideas).toBe(false);
  });
});

describe("date helpers", () => {
  it("adds days to the start date across a month end", () => {
    expect(dateAt("2026-12-30", 3)).toBe("2027-01-02");
  });

  it("takes the day of the month without a leading zero", () => {
    expect(dayOfMonth("2026-12-01")).toBe("1");
    expect(dayOfMonth("2026-12-21")).toBe("21");
  });
});
