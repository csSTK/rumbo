import { currentFormatters, i18n } from "../../../shared/i18n";
import { fromMinor } from "../../../shared/money";
import type { Day, Leg, OriginLeg } from "../api";
import { isTransfer } from "./transferRule";

/**
 * The legs shown for a day (every leg arriving at one of its stops), or for the whole trip when `day` is null.
 * With `originLegs`, the routed origin legs at the day's stops are added (start leg: first day, end leg: last day),
 * so totals, tolls and zones match the server's drive time.
 */
export function legsForDay(days: Day[], day: Day | null, legs: Leg[], originLegs: OriginLeg[] = []): Leg[] {
  const all = days.flatMap((d) => d.stops.map((s) => ({ dayId: d.id, id: s.id })));
  const byPair = new Map(legs.map((l) => [`${l.from_stop_id}>${l.to_stop_id}`, l]));
  const result: Leg[] = [];
  for (let i = 1; i < all.length; i++) {
    if (day && all[i].dayId !== day.id) continue;
    const from = all[i - 1].id;
    const to = all[i].id;
    result.push(
      byPair.get(`${from}>${to}`) ?? {
        from_stop_id: from,
        to_stop_id: to,
        status: "uncomputed",
        mode: null,
        distance_m: null,
        duration_s: null,
        geometry: null,
        toll_countries: [],
      },
    );
  }
  const dayIds = new Set(day ? day.stops.map((s) => s.id) : all.map((s) => s.id));
  for (const o of originLegs) {
    if (!dayIds.has(o.stop_id) || o.duration_s === null || o.distance_m === null) continue;
    result.push({
      from_stop_id: o.origin_end === "start" ? "" : o.stop_id,
      to_stop_id: o.origin_end === "start" ? o.stop_id : "",
      status: "computed",
      mode: o.mode,
      distance_m: o.distance_m,
      duration_s: o.duration_s,
      geometry: o.geometry,
      toll_countries: o.toll_countries ?? [],
      unpaved_m: o.unpaved_m,
      has_ferry: o.has_ferry,
      low_emission_zones: o.low_emission_zones,
    });
  }
  return result;
}

/**
 * The synced legs plus a placeholder for every consecutive stop pair that has none (new or moved
 * stops, or a trip without a vehicle), so the UI never waits for the server to derive them. On a `city` trip a pair
 * the server treats as a transfer (see `isTransfer`) is a `not_applicable` placeholder at once, so offline or before
 * the server answers it shows the Transfer row, the same state the server's answer then has.
 */
export function withPlaceholderLegs(days: Day[], legs: Leg[], routable: boolean, city = false): Leg[] {
  const known = new Set(legs.map((l) => `${l.from_stop_id}>${l.to_stop_id}`));
  const stops = days.flatMap((d) => d.stops.map((s) => ({ ...s, stayId: d.stay_id })));
  const missing: Leg[] = [];
  for (let i = 1; i < stops.length; i++) {
    if (known.has(`${stops[i - 1].id}>${stops[i].id}`)) continue;
    missing.push({
      from_stop_id: stops[i - 1].id,
      to_stop_id: stops[i].id,
      status: routable && !isTransfer(city, stops[i - 1].place, stops[i].place, stops[i - 1].stayId, stops[i].stayId) ? "uncomputed" : "not_applicable",
      mode: null,
      distance_m: null,
      duration_s: null,
      geometry: null,
      toll_countries: [],
    });
  }
  return missing.length === 0 ? legs : [...legs, ...missing];
}

export interface Summary {
  seconds: number;
  meters: number;
  /** Legs without a known route (failed, pending or no route). */
  unknown: number;
  /** False when the trip has no vehicle profile, so nothing can be routed. */
  applicable: boolean;
  count: number;
  tollCountries: string[];
}

export function summarize(legs: Leg[]): Summary {
  const computed = legs.filter((l) => l.status === "computed");
  return {
    seconds: computed.reduce((n, l) => n + (l.duration_s ?? 0), 0),
    meters: computed.reduce((n, l) => n + (l.distance_m ?? 0), 0),
    unknown: legs.filter((l) => l.status === "uncomputed").length,
    applicable: legs.length === 0 || legs.some((l) => l.status !== "not_applicable"),
    count: legs.length,
    tollCountries: [...new Set(computed.flatMap((l) => l.toll_countries))].sort(),
  };
}

export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return i18n.t("day:stats.minutes", { count: m });
  return m === 0 ? i18n.t("day:stats.hours", { count: h }) : i18n.t("day:stats.hoursMinutes", { h, m });
}

/** A distance in the UI language's units: 800 m, 1.5 km (see `formatDistance` in shared/i18n/formatters.ts). */
export function formatDistance(meters: number): string {
  return currentFormatters().formatDistance(meters);
}

/** "€60.00 / day" for one day, "€180.00 / 3 days" for the whole trip. */
export function formatBudget(minor: number, currency: string, days: number | null): string {
  const amount = fromMinor(minor, currency) * (days ?? 1);
  const money = currentFormatters().formatCurrency(amount, currency);
  return days === null
    ? i18n.t("day:stats.budgetPerDay", { amount: money })
    : i18n.t("day:stats.budgetDays", { amount: money, count: days });
}
