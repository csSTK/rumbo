import { dayHours, type DayHours } from "../../../shared/hours/openingHours";
import type { Formatters } from "../../../shared/i18n/formatters";

/** The Monday (YYYY-MM-DD) of the week that contains `date`. */
export function mondayOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Today on this device as YYYY-MM-DD, for a stop without a date. */
export function deviceToday(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 0 = Monday ... 6 = Sunday. */
export const weekdayIndex = (date: string): number => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;

/** "10:00–18:00, 19:00–22:00" from the evaluator's intervals, through the shared clock and list formatters and the catalog's range pattern. */
export function intervalsText(
  hours: DayHours,
  f: Pick<Formatters, "formatClock" | "formatList">,
  range: (from: string, to: string) => string,
): string {
  return f.formatList(hours.intervals.map(([a, b]) => range(f.formatClock(a), f.formatClock(b))));
}

/** True when the rule is open on `date` unless it is a public holiday: a closed holiday is then closed by its PH rule. */
export function closedByHoliday(rule: string, date: string, isHoliday: boolean): boolean {
  return isHoliday && dayHours(rule, date, false).kind !== "closed" && dayHours(rule, date, true).kind === "closed";
}
