import type { Day, PlaceBrief, Stay } from "../api";

/** What the Add transport sheet starts with: both ends (null = search) and the departure date. */
export interface TransportDefaults {
  from: PlaceBrief | null;
  to: PlaceBrief | null;
  /** YYYY-MM-DD; null without trip dates. */
  date: string | null;
}

/** ISO date `position` days after `start`. */
export function dateOfPosition(start: string | null, position: number): string | null {
  if (!start) return null;
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + position);
  return d.toISOString().slice(0, 10);
}

const firstPosition = (s: Stay) => Math.min(...s.days.map((d) => d.position));
const lastPosition = (s: Stay) => Math.max(...s.days.map((d) => d.position));
const placed = (stays: Stay[]) => stays.filter((s) => s.days.length > 0).sort((a, b) => firstPosition(a) - firstPosition(b));

/**
 * Defaults for a day: from the day's own stay, else the stay before it, else the trip origin; to the
 * next stay after the day, else the trip origin.
 */
export function dayDefaults(stays: Stay[], day: Pick<Day, "position" | "stay_id">, origin: PlaceBrief | null, startDate: string | null): TransportDefaults {
  const list = placed(stays);
  const own = list.find((s) => s.id === day.stay_id);
  const before = [...list].reverse().find((s) => lastPosition(s) < day.position);
  const after = list.find((s) => firstPosition(s) > day.position);
  return {
    from: own?.place ?? before?.place ?? origin,
    to: after?.place ?? origin,
    date: dateOfPosition(startDate, day.position),
  };
}

/** Defaults for the gap before stay `index` (`null` = after the last stay): previous stay or origin to that stay or origin, departing on the last day of the previous stay. */
export function gapDefaults(stays: Stay[], next: Stay | null, origin: PlaceBrief | null, startDate: string | null): TransportDefaults {
  const list = placed(stays);
  const i = next ? list.findIndex((s) => s.id === next.id) : list.length;
  const prev = i > 0 ? list[i - 1] : undefined;
  // Departure = the earlier boundary of the gap (last day of the previous stay, else the day before the next one's first day, at least day 1), so it is never after the arrival.
  const date = prev ? lastPosition(prev) : next ? Math.max(0, firstPosition(next) - 1) : 0;
  return { from: prev?.place ?? origin, to: next?.place ?? origin, date: dateOfPosition(startDate, date) };
}
