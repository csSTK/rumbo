import { describe, expect, it } from "vitest";
import { type RangeStay, stayRanges } from "./quickSetup";

const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ id: `d${from + i}` }));
const stay = (id: string, nights: number, from?: number): RangeStay => ({ id, nights, days: from ? ids(nights, from) : [] });

describe("stayRanges", () => {
  it("gives consecutive stays consecutive date ranges", () => {
    const days = ids(5);
    const r = stayRanges([stay("A", 2, 1), stay("B", 3, 3)], days, "2026-12-01");
    expect(r.get("A")).toEqual({ first: 0, last: 1, start: "2026-12-01", end: "2026-12-02" });
    expect(r.get("B")).toEqual({ first: 2, last: 4, start: "2026-12-03", end: "2026-12-05" });
  });

  it("has index ranges but no dates without a trip start date", () => {
    const r = stayRanges([stay("A", 2, 1)], ids(2), null);
    expect(r.get("A")).toEqual({ first: 0, last: 1, start: null, end: null });
  });

  it("shifts later stays when the nights of an earlier one change", () => {
    const before = stayRanges([stay("A", 2, 1), stay("B", 2, 3)], ids(4), "2026-12-01");
    const after = stayRanges([stay("A", 3, 1), stay("B", 2, 4)], ids(5), "2026-12-01");
    expect(before.get("B")?.start).toBe("2026-12-03");
    expect(after.get("B")?.start).toBe("2026-12-04");
    expect(after.get("B")?.end).toBe("2026-12-05");
  });

  it("places a stay without days after the previous one by its nights", () => {
    const r = stayRanges([stay("A", 2, 1), stay("B", 3)], ids(2), "2026-12-01");
    expect(r.get("B")).toEqual({ first: 2, last: 4, start: "2026-12-03", end: "2026-12-05" });
  });

  it("follows the days when days outside a stay come first", () => {
    const days = ids(4);
    const r = stayRanges([stay("A", 2, 3)], days, "2026-12-01");
    expect(r.get("A")).toEqual({ first: 2, last: 3, start: "2026-12-03", end: "2026-12-04" });
  });

  it("crosses month boundaries", () => {
    const r = stayRanges([stay("A", 3, 1)], ids(3), "2026-12-30");
    expect(r.get("A")?.end).toBe("2027-01-01");
  });

  it("skips days outside any stay when placing a stay without days", () => {
    const days = ids(4);
    const r = stayRanges([{ id: "A", nights: 2, days: [{ id: "d2" }, { id: "d3" }] }, stay("B", 1)], days, "2026-12-01");
    expect(r.get("B")).toEqual({ first: 4, last: 4, start: "2026-12-05", end: "2026-12-05" });
    expect(stayRanges([stay("C", 2)], days, null).get("C")?.first).toBe(4);
  });
});
