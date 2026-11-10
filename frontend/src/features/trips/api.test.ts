import { describe, expect, it } from "vitest";
import { formatDailyBudget } from "./api";

describe("formatDailyBudget", () => {
  it("formats EUR with two decimals", () => {
    expect(formatDailyBudget(6000, "EUR")).toBe("€60.00 / day");
  });
  it("formats JPY as whole yen", () => {
    expect(formatDailyBudget(5000, "JPY")).toBe("¥5,000 / day");
  });
});
