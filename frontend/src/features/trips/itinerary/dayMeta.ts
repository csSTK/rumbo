import type { Day, Issue } from "../api";
import { timeLabel } from "../day/StopRow";

/** What a day row shows besides its title: counted from the local day and the feasibility issues. */
export interface DayMeta {
  stops: number;
  /** "HH:MM" of the last stop that has a planned arrival, else null. */
  arrival: string | null;
  /** The day's first issue, errors before warnings; null when there is none. */
  warning: Issue | null;
  /** An empty day offers Ideas to editors; viewers get no chip. */
  ideas: boolean;
}

/** One closed day's row data. Pure: no network, no timeline. */
export function dayMeta(day: Day, issues: Issue[], canEdit: boolean): DayMeta {
  const own = issues.filter((i) => i.day_id === day.id);
  const warning = own.find((i) => i.severity === "error") ?? own[0] ?? null;
  const timed = [...day.stops].reverse().find((s) => s.planned_arrival);
  return {
    stops: day.stops.length,
    arrival: timed?.planned_arrival ? timeLabel(timed.planned_arrival) : null,
    warning,
    ideas: canEdit && day.stops.length === 0,
  };
}

/** ISO date `index` days after `start`, without time zone shifts. */
export function dateAt(start: string, index: number): string {
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + index);
  return d.toISOString().slice(0, 10);
}

/** Day of the month of an ISO date, for the date tile. */
export function dayOfMonth(iso: string): string {
  return String(Number(iso.slice(8, 10)));
}
