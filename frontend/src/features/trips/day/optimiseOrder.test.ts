import { describe, expect, it } from "vitest";
import type { PlaceBrief } from "../api";
import { dayStartPoint, haversine, isPinned, matrixCost, optimiseOrder, type CostFn, type OptPoint, type OptStop } from "./optimiseOrder";

const pt = (id: string, lon: number, lat: number): OptPoint => ({ id, longitude: lon, latitude: lat });
const stop = (id: string, lon: number, lat: number, pinned = false): OptStop => ({
  id,
  place: pt(`p-${id}`, lon, lat),
  planned_arrival: pinned ? "2026-06-01T10:00:00Z" : null,
  planned_departure: null,
});
const line = (ids: string[]) => ids.map((id, i) => stop(id, i * 0.1, 0));

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

describe("optimiseOrder", () => {
  it("reorders a zigzag along a line from the start point", () => {
    const stops = [stop("c", 0.3, 0), stop("a", 0.1, 0), stop("d", 0.4, 0), stop("b", 0.2, 0)];
    const r = optimiseOrder(stops, pt("s", 0, 0));
    expect(r.order).toEqual(["a", "b", "c", "d"]);
    expect(r.changed).toBe(true);
    expect(r.totalAfter).toBeLessThan(r.totalBefore);
  });

  it("returns changed=false and the same order for an optimal day", () => {
    const stops = line(["a", "b", "c", "d"]);
    const r = optimiseOrder(stops, pt("s", -0.1, 0));
    expect(r.changed).toBe(false);
    expect(r.order).toEqual(["a", "b", "c", "d"]);
    expect(r.totalAfter).toBe(r.totalBefore);
  });

  it("handles empty and single-stop days", () => {
    expect(optimiseOrder([], null)).toMatchObject({ order: [], changed: false, totalBefore: 0 });
    expect(optimiseOrder([stop("a", 1, 1)], pt("s", 0, 0)).changed).toBe(false);
  });

  it("keeps pinned stops at their index and optimises between them", () => {
    // a(pinned) x z y b(pinned): free x z y lie on a line between a and b, so the order is x y z
    const stops = [stop("a", 0, 0, true), stop("x", 0.1, 0), stop("z", 0.3, 0), stop("y", 0.2, 0), stop("b", 0.4, 0, true)];
    const r = optimiseOrder(stops, null);
    expect(r.order).toEqual(["a", "x", "y", "z", "b"]);
    expect(r.order[0]).toBe("a");
    expect(r.order[4]).toBe("b");
  });

  it("treats a planned_departure alone as pinned", () => {
    expect(isPinned({ planned_arrival: null, planned_departure: "2026-06-01T10:00:00Z" })).toBe(true);
    expect(isPinned({ planned_arrival: null, planned_departure: null })).toBe(false);
  });

  it("uses the preceding pinned stop as segment start, not the day start", () => {
    // start far west; pinned p in the east; after p the free stops must be ordered from p, not from the start
    const stops = [stop("p", 5, 0, true), stop("far", 5.3, 0), stop("near", 5.1, 0)];
    const r = optimiseOrder(stops, pt("s", 0, 0));
    expect(r.order).toEqual(["p", "near", "far"]);
  });

  it("makes the part after the last pinned stop an open path (no return)", () => {
    const stops = [stop("p", 0, 0, true), stop("b", 0.2, 0), stop("a", 0.1, 0)];
    expect(optimiseOrder(stops, null).order).toEqual(["p", "a", "b"]);
  });

  it("ends a segment at the following pinned stop", () => {
    // free stops between start (0) and pinned end (1): a path ending at the pin prefers the one near the pin last
    const stops = [stop("n2", 0.8, 0), stop("n1", 0.2, 0), stop("end", 1, 0, true)];
    expect(optimiseOrder(stops, pt("s", 0, 0)).order).toEqual(["n1", "n2", "end"]);
  });

  it("without a start picks the best starting stop for the first segment", () => {
    const stops = [stop("b", 0.1, 0), stop("c", 0.2, 0), stop("a", 0, 0)];
    const r = optimiseOrder(stops, null);
    expect(r.totalAfter).toBeLessThan(r.totalBefore);
    expect(["a,b,c", "c,b,a"]).toContain(r.order.join());
  });

  it("uses a custom cost: asymmetric matrix by place id", () => {
    const m: Record<string, number> = { "s>a": 1, "s>b": 100, "a>b": 1, "b>a": 100, "s>c": 50, "a>c": 50, "b>c": 1, "c>a": 50, "c>b": 50 };
    const cost = matrixCost((f, t) => m[`${f}>${t}`]);
    const r = optimiseOrder([stop("b", 0, 0), stop("a", 0, 0), stop("c", 0, 0)], pt("s", 0, 0), cost);
    expect(r.order).toEqual(["a", "b", "c"]);
    expect(r.totalAfter).toBe(3);
  });

  it("tells two stops at the same place apart by stop id in the matrix", () => {
    const same = (id: string): OptStop => ({ ...stop(id, 0, 0), place: pt("p-same", 0, 0) });
    const m: Record<string, number> = { "s>x": 10, "s>y": 1, "y>x": 1, "x>y": 10 };
    const r = optimiseOrder([same("x"), same("y")], pt("s", 0, 0), matrixCost((f, t) => m[`${f}>${t}`]));
    expect(r.order).toEqual(["y", "x"]);
    expect(r.totalBefore).toBe(20);
    expect(r.totalAfter).toBe(2);
  });

  it("does not throw on null matrix entries and never picks them when avoidable", () => {
    const cost = matrixCost((f, t) => (f === "a" && t === "c" ? null : 1));
    const r = optimiseOrder([stop("a", 0, 0), stop("c", 0, 0), stop("b", 0, 0)], pt("s", 0, 0), cost);
    expect(r.totalAfter).toBeLessThanOrEqual(r.totalBefore);
    expect(r.order.join("")).not.toContain("ac");
  });

  it("handles an all-null matrix without throwing and keeps the order", () => {
    const stops = line(["a", "b", "c"]);
    const r = optimiseOrder(stops, pt("s", 0, 0), () => null);
    expect(r.changed).toBe(false);
    expect(r.order).toEqual(["a", "b", "c"]);
  });

  it("never increases the total over many random days (haversine and matrix cost)", () => {
    const rand = rng(42);
    for (let n = 0; n < 300; n++) {
      const count = Math.floor(rand() * 9);
      const stops = Array.from({ length: count }, (_, i) => stop(`s${i}`, rand() * 2, 40 + rand() * 2, rand() < 0.25));
      const start = rand() < 0.6 ? pt("start", rand() * 2, 40 + rand() * 2) : null;
      const matrix = new Map<string, number | null>();
      const all = [...(start ? [start] : []), ...stops.map((s) => ({ ...s.place, id: s.id }))];
      for (const a of all) for (const b of all) if (a.id !== b.id) matrix.set(`${a.id}>${b.id}`, rand() < 0.1 ? null : Math.round(rand() * 1000));
      const costs: CostFn[] = [haversine, matrixCost((f, t) => matrix.get(`${f}>${t}`))];
      for (const cost of costs) {
        const r = optimiseOrder(stops, start, cost);
        expect(r.totalAfter).toBeLessThanOrEqual(r.totalBefore);
        expect([...r.order].sort()).toEqual(stops.map((s) => s.id).sort());
        stops.forEach((s, i) => {
          if (isPinned(s)) expect(r.order[i]).toBe(s.id);
        });
        if (!r.changed) expect(r.order).toEqual(stops.map((s) => s.id));
      }
    }
  });
});

describe("dayStartPoint", () => {
  const place = (id: string): PlaceBrief => ({ id, name: id, longitude: 1, latitude: 2 }) as PlaceBrief;
  const days = [
    { position: 0, lodging_id: "l1", stay_id: "s1" },
    { position: 1, lodging_id: null, stay_id: "s1" },
    { position: 2, lodging_id: null, stay_id: null },
  ];
  const lodgings = [{ id: "l1", place: place("hotel") }];
  const stays = [{ id: "s1", place: place("city") }];
  const origin = place("home");

  it("prefers the previous day's lodging", () => {
    expect(dayStartPoint({ position: 1 }, days, lodgings, stays, origin)?.id).toBe("hotel");
  });
  it("falls back to the previous day's stay", () => {
    expect(dayStartPoint({ position: 2 }, days, lodgings, stays, origin)?.id).toBe("city");
  });
  it("falls back to the trip origin", () => {
    expect(dayStartPoint({ position: 3 }, days, lodgings, stays, origin)?.id).toBe("home");
    expect(dayStartPoint({ position: 0 }, days, lodgings, stays, origin)?.id).toBe("home");
  });
  it("returns null with nothing known", () => {
    expect(dayStartPoint({ position: 0 }, days, lodgings, stays, null)).toBeNull();
  });
});
