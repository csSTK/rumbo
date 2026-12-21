const DAY_MS = 86_400_000

/** The zone when the runtime knows it as an IANA name, else null (missing, empty or unknown: callers use the device zone). */
export function knownZone(zone: string | null | undefined): string | null {
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

/** The calendar date (YYYY-MM-DD) of an instant in an IANA zone; the device zone when the zone is missing or unknown. */
export function calendarDate(instant: Date | string, zone?: string | null): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: knownZone(zone) ?? undefined,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));
}

/** Date of a trip day: the trip's start date (YYYY-MM-DD) plus `position` days, in calendar arithmetic (no DST shift). */
export function tripDate(startDate: string, position: number): string {
  return new Date(Date.parse(`${startDate}T00:00:00Z`) + position * DAY_MS).toISOString().slice(0, 10);
}

/** Whole calendar days from date `a` to date `b` (both YYYY-MM-DD); calendar arithmetic in UTC, so DST never matters. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}
