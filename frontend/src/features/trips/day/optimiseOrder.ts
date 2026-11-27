import type { Day, Lodging, PlaceBrief, Stay } from "../api";

/** A location the optimiser measures between; `id` is what a duration matrix is keyed by (stop id for stops, place id for the start). */
export interface OptPoint {
  id: string;
  longitude: number;
  latitude: number;
}

/** The part of a local `Stop` the optimiser reads. A stop with a planned time is pinned and keeps its index. */
export interface OptStop {
  id: string;
  place: OptPoint;
  planned_arrival: string | null;
  planned_departure: string | null;
}

/** Cost from `a` to `b` (metres, seconds, ...); `null` = no usable value. */
export type CostFn = (a: OptPoint, b: OptPoint) => number | null;

export interface OptimiseResult {
  /** Stop ids in the proposed order (the current order when nothing got cheaper). */
  order: string[];
  totalBefore: number;
  totalAfter: number;
  changed: boolean;
}

/** Cost standing in for an unusable (null) leg: large enough to never be chosen over a usable one. */
export const UNUSABLE_COST = 1e12;

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversine(a: OptPoint, b: OptPoint): number {
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Cost function from a duration matrix lookup by point id (stop ids, plus the start place id); a missing or non-finite entry is unusable (`null`). */
export function matrixCost(lookup: (fromId: string, toId: string) => number | null | undefined): CostFn {
  return (a, b) => {
    if (a.id === b.id) return 0;
    const v = lookup(a.id, b.id);
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  };
}

export const isPinned = (s: Pick<OptStop, "planned_arrival" | "planned_departure">) => Boolean(s.planned_arrival || s.planned_departure);

const EPS = 1e-9;

/** Cost of the path start? -> nodes -> end?. */
function pathCost(nodes: OptPoint[], start: OptPoint | null, end: OptPoint | null, cost: (a: OptPoint, b: OptPoint) => number): number {
  const all = [...(start ? [start] : []), ...nodes, ...(end ? [end] : [])];
  let sum = 0;
  for (let i = 1; i < all.length; i++) sum += cost(all[i - 1], all[i]);
  return sum;
}

function nearestNeighbour(items: number[], first: number | null, pts: OptPoint[], start: OptPoint | null, cost: (a: OptPoint, b: OptPoint) => number): number[] {
  const left = new Set(items);
  const out: number[] = [];
  let cur: OptPoint | null = start;
  if (first !== null) {
    out.push(first);
    left.delete(first);
    cur = pts[first];
  }
  while (left.size > 0) {
    let best = -1;
    let bestCost = Infinity;
    for (const i of left) {
      const c = cur ? cost(cur, pts[i]) : 0;
      if (best === -1 || c < bestCost) {
        best = i;
        bestCost = c;
      }
    }
    out.push(best);
    left.delete(best);
    cur = pts[best];
  }
  return out;
}

function twoOpt(order: number[], pts: OptPoint[], start: OptPoint | null, end: OptPoint | null, cost: (a: OptPoint, b: OptPoint) => number): number[] {
  let best = [...order];
  let bestCost = pathCost(best.map((i) => pts[i]), start, end, cost);
  for (let pass = 0; pass < 100; pass++) {
    let improved = false;
    for (let i = 0; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const cand = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        const c = pathCost(cand.map((k) => pts[k]), start, end, cost);
        if (c < bestCost - EPS) {
          best = cand;
          bestCost = c;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return best;
}

/** Best order of one segment's free stops between fixed `start` and `end`; the current order unless strictly cheaper. */
function optimiseSegment(pts: OptPoint[], start: OptPoint | null, end: OptPoint | null, cost: (a: OptPoint, b: OptPoint) => number): number[] {
  const current = pts.map((_, i) => i);
  if (pts.length < 2) return current;
  const starts: (number | null)[] = start ? [null] : current;
  let best = current;
  let bestCost = pathCost(pts, start, end, cost);
  for (const first of starts) {
    const cand = twoOpt(nearestNeighbour(current, first, pts, start, cost), pts, start, end, cost);
    const c = pathCost(cand.map((i) => pts[i]), start, end, cost);
    if (c < bestCost - EPS) {
      best = cand;
      bestCost = c;
    }
  }
  return best;
}

/**
 * Reorder the unpinned stops of one day to shorten the route. Pinned stops (a planned time) keep their
 * index; the free stops between two pinned stops (or the day start point and the first pinned stop, or after
 * the last pinned stop as an open path) are reordered per segment with nearest neighbour plus 2-opt. A
 * segment only changes when strictly cheaper, so `totalAfter <= totalBefore` always holds. With no `start`
 * the first segment's start is free (best over all starting stops).
 */
export function optimiseOrder(stops: OptStop[], start: OptPoint | null, cost: CostFn = haversine): OptimiseResult {
  const safe = (a: OptPoint, b: OptPoint): number => {
    const c = cost(a, b);
    return typeof c === "number" && Number.isFinite(c) ? c : UNUSABLE_COST;
  };
  const order = stops.map((s) => s.id);
  // nodes are keyed by stop id (what the duration matrix uses); the start keeps its own (place) id
  const node = new Map(stops.map((s) => [s.id, { ...s.place, id: s.id }]));
  const total = (list: OptStop[]) => pathCost(list.map((s) => node.get(s.id)!), start, null, safe);
  const totalBefore = total(stops);

  const result: OptStop[] = [...stops];
  let from = 0;
  while (from <= stops.length) {
    let to = from;
    while (to < stops.length && !isPinned(stops[to])) to++;
    // free stops are [from, to); stops[to] (if any) is the pinned end
    const segStart = from > 0 ? node.get(stops[from - 1].id)! : start;
    const segEnd = to < stops.length ? node.get(stops[to].id)! : null;
    const free = stops.slice(from, to);
    const idx = optimiseSegment(free.map((s) => node.get(s.id)!), segStart, segEnd, safe);
    idx.forEach((k, n) => {
      result[from + n] = free[k];
    });
    from = to + 1;
  }

  const totalAfter = total(result);
  if (!(totalAfter < totalBefore - EPS)) return { order, totalBefore, totalAfter: totalBefore, changed: false };
  const next = result.map((s) => s.id);
  return { order: next, totalBefore, totalAfter, changed: next.some((id, i) => id !== order[i]) };
}

/**
 * Where a day's route starts, from local data: the previous day's lodging place, else the previous day's
 * stay place, else the trip origin, else `null`. `days` are the trip's days (any order).
 */
export function dayStartPoint(
  day: Pick<Day, "position">,
  days: Pick<Day, "position" | "lodging_id" | "stay_id">[],
  lodgings: Pick<Lodging, "id" | "place">[],
  stays: Pick<Stay, "id" | "place">[],
  origin: PlaceBrief | null | undefined,
): PlaceBrief | null {
  const prev = days.find((d) => d.position === day.position - 1);
  const lodging = prev?.lodging_id ? lodgings.find((l) => l.id === prev.lodging_id) : undefined;
  if (lodging) return lodging.place;
  const stay = prev?.stay_id ? stays.find((s) => s.id === prev.stay_id) : undefined;
  return stay?.place ?? origin ?? null;
}
