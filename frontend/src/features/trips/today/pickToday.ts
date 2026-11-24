import type { Day, Trip } from "../api";

const MS_PER_DAY = 86_400_000;

function validZone(timeZone: string | null | undefined): string | undefined {
  if (!timeZone) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return timeZone;
  } catch {
    return undefined; // unknown zone: behave as if the place had none
  }
}

/** The calendar date (YYYY-MM-DD) at `now` in `timeZone`; the device zone when it is missing or invalid. */
export function localDate(now: Date, timeZone?: string | null): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: validZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Minutes since local midnight at `now` in `timeZone` (device zone as fallback). */
export function localClock(now: Date, timeZone?: string | null): number {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: validZone(timeZone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (get("hour") % 24) * 60 + get("minute");
}

/** Whole days from date `a` to date `b` (both YYYY-MM-DD); calendar arithmetic in UTC, so DST never matters. */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / MS_PER_DAY);
}

/** An arrival instant and the IANA zone of the place it arrives at. */
export interface Arrival {
  at: Date;
  zone: string;
}

export type TodayPick =
  | { status: "no-dates" }
  | { status: "before"; daysUntil: number }
  | { status: "after" }
  /** `day` is null when the date is inside the trip but no day was planned for it. `timeZone` is null for the device-zone fallback. */
  | { status: "today"; date: string; day: Day | null; dayIndex: number; timeZone: string | null };

/** Zone of a day: its first stop's place, else the nearest planned stop (a day without stops is spent where the trip is). */
function zoneOfDay(days: Day[], index: number, zones: ReadonlyMap<string, string | null>): string | null {
  const sorted = [...days].sort((a, b) => a.position - b.position);
  const zone = (d: Day | undefined) => {
    const first = d?.stops[0];
    return first ? (validZone(zones.get(first.place_id)) ?? null) : null;
  };
  const exact = zone(sorted.find((d) => d.position === index));
  if (exact) return exact;
  const nearest = sorted
    .filter((d) => zone(d))
    .sort((a, b) => Math.abs(a.position - index) - Math.abs(b.position - index))[0];
  return zone(nearest);
}

/**
 * Which day of the trip is "today". Trip days are start_date + position, and the date is the local date in
 * the time zone of the day's first stop (`zones` maps place id to IANA zone). The zone depends on the day and
 * the day on the zone, so: first guess with the device zone, then with the guessed day's zone, then settle on
 * the zone of the resulting day. Without any zone data the device zone is used (`timeZone: null`).
 */
export function pickToday(
  trip: Pick<Trip, "start_date" | "end_date">,
  days: Day[],
  now: Date,
  zones: ReadonlyMap<string, string | null>,
  arrivals: Arrival[] = [],
): TodayPick {
  if (!trip.start_date) return { status: "no-dates" };
  const indexAt = (zone: string | null) => daysBetween(trip.start_date as string, localDate(now, zone));

  let zone: string | null = null;
  let index = indexAt(zone);
  for (let i = 0; i < 2; i++) {
    zone = zoneOfDay(days, index, zones) ?? zone;
    index = indexAt(zone);
  }
  zone = zoneOfDay(days, index, zones) ?? zone;
  // On a travel day (outside any stay) the zone is the arrival place's once the transport has arrived.
  const settled = days.find((d) => d.position === index);
  if (!settled?.stay_id) {
    const landed = arrivals
      .filter((a) => a.at.getTime() <= now.getTime() && validZone(a.zone) && localDate(a.at, a.zone) === localDate(now, a.zone))
      .sort((a, b) => b.at.getTime() - a.at.getTime())[0];
    if (landed) {
      zone = landed.zone;
      index = indexAt(zone);
    }
  }

  const lastIndex = trip.end_date
    ? daysBetween(trip.start_date, trip.end_date)
    : Math.max(-1, ...days.map((d) => d.position));
  if (index < 0) return { status: "before", daysUntil: -index };
  if (index > lastIndex) return { status: "after" };
  return {
    status: "today",
    date: localDate(now, zone),
    day: days.find((d) => d.position === index) ?? null,
    dayIndex: index,
    timeZone: zone,
  };
}

function minutesOf(t: string | null): number | null {
  if (!t) return null;
  const [h, m] = t.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

/**
 * Index of the next stop to head for: the first one whose departure (else arrival) is still ahead of
 * `nowMinutes`. Without any times that is the first stop; null when every stop is behind us.
 */
export function nextStopIndex(
  etas: { arrival: string | null; departure: string | null }[],
  nowMinutes: number,
): number | null {
  for (const [i, e] of etas.entries()) {
    const end = minutesOf(e.departure) ?? minutesOf(e.arrival);
    if (end === null || end > nowMinutes) return i;
  }
  return null;
}

/** Directions link built from coordinates only (never from stored text), or null for invalid ones. */
export function mapsUrl(latitude: number, longitude: number): string | null {
  if (!validPoint(latitude, longitude)) return null;
  const params = new URLSearchParams({ api: "1", destination: `${latitude},${longitude}` });
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

function validPoint(latitude: unknown, longitude: unknown): boolean {
  if (typeof latitude !== "number" || typeof longitude !== "number") return false;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
}

/** Public transport directions between two points (coordinates only; the Maps URL API takes no departure time), or null if either is missing or invalid. */
export function transitUrl(
  from: { latitude: number; longitude: number } | null | undefined,
  to: { latitude: number; longitude: number } | null | undefined,
): string | null {
  if (!from || !to || !validPoint(from.latitude, from.longitude) || !validPoint(to.latitude, to.longitude)) return null;
  const params = new URLSearchParams({
    api: "1",
    origin: `${from.latitude},${from.longitude}`,
    destination: `${to.latitude},${to.longitude}`,
    travelmode: "transit",
  });
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}
