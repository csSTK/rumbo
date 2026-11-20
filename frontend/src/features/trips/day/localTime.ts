/** Offset (ms, local minus UTC) of an IANA zone at an instant; 0 for the zone-less device case is handled by the caller. */
function offsetAt(instant: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** True for a zone name Intl knows. */
export function isValidZone(zone: string | null | undefined): zone is string {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The UTC instant (ISO string) of a wall-clock date ("YYYY-MM-DD") and time ("HH:mm") in an IANA zone
 * (the device's zone when none or unknown). Uses Intl only: the offset is taken at the guessed instant
 * and re-checked at the corrected one, so a DST change between the two is handled. A time skipped by a
 * spring-forward gap lands an hour later; an ambiguous autumn time takes the earlier instant.
 * Returns null for a malformed date or time.
 */
export function zonedToUtc(date: string, time: string, zone: string | null | undefined): string | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return null;
  const wall = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]));
  if (Number.isNaN(wall)) return null;
  if (!isValidZone(zone)) {
    const local = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]));
    return Number.isNaN(local.getTime()) ? null : local.toISOString();
  }
  const first = wall - offsetAt(wall, zone);
  const second = wall - offsetAt(first, zone);
  if (first === second) return new Date(first).toISOString();
  // The offset changed between the guess and the corrected instant: prefer the one that round-trips.
  return new Date(offsetAt(second, zone) === wall - second ? second : first).toISOString();
}
