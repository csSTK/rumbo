import type { Day, Issue, IssueCode, Stop } from "../api";
import { dateOfPosition } from "../day/transportDefaults";

/** The warnings an "it's open" confirmation on a stop switches off. */
export const HOURS_CODES: ReadonlySet<IssueCode> = new Set<IssueCode>(["closed", "closed_all_day", "closes_during_visit"]);

/** Whether a member confirmed the stop as open for `date`, the current date of its day (null: undated trip). */
export function isConfirmedOpen(stop: { hours_confirmed_for?: string | null }, date: string | null): boolean {
  return date !== null && stop.hours_confirmed_for === date;
}

/**
 * Drops the opening-hours warnings of confirmed stops. The server does the same, but its answer may
 * be older than a confirmation made on this device (offline, or not synced yet).
 */
export function withoutConfirmedHours(issues: Issue[], days: Day[], startDate: string | null): Issue[] {
  const confirmed = new Set(
    days.flatMap((d) => d.stops.filter((s: Stop) => isConfirmedOpen(s, dateOfPosition(startDate, d.position))).map((s) => s.id)),
  );
  return issues.filter((i) => !(HOURS_CODES.has(i.code) && i.stop_id && confirmed.has(i.stop_id)));
}
