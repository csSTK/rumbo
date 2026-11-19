import { describe, expect, it } from "vitest";
import type { Day, Lodging } from "../api";
import { lodgingToday } from "./lodgingToday";

const days = [0, 1, 2, 3].map((p) => ({ id: `d${p}`, position: p, stops: [] }) as unknown as Day);
const lodging = (id: string, ids: number[]) => ({ id, days: ids.map((i) => days[i]) }) as unknown as Lodging;
const kinds = (l: Lodging[], i: number) => lodgingToday(l, days, days[i]).map((e) => e.kind);

describe("lodgingToday", () => {
  const a = lodging("a", [0, 1, 2]);
  it("first night is check-in", () => expect(kinds([a], 0)).toEqual(["check-in"]));
  it("middle night is night n of N", () => {
    expect(lodgingToday([a], days, days[1])).toEqual([{ kind: "night", lodging: a, n: 2, total: 3 }]);
  });
  it("day after the last night is check-out", () => expect(kinds([a], 3)).toEqual(["check-out"]));
  it("overlapping lodgings on a day show the first one's night", () => expect(kinds([a, lodging("b", [2, 3])], 2)).toEqual(["night"]));
  it("hotel switch shows check-out and check-in", () => expect(kinds([lodging("a", [0, 1]), lodging("b", [2, 3])], 2)).toEqual(["check-out", "check-in"]));
  it("no lodging shows nothing", () => expect(kinds([], 1)).toEqual([]));
});
