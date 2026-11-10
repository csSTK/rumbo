import type { Issue } from "../api";

/** Where a picked charger goes: a day and a position in it. */
export interface ChargerTarget {
  dayId: string;
  position: number;
}

/**
 * Same-day leg: right after the leg's from-stop. A leg crossing a day boundary: the first stop of
 * the day showing the warning (not the end of the previous day).
 */
export function chargerTarget(
  issue: Pick<Issue, "day_id">,
  from: { day_id: string; position: number },
): ChargerTarget {
  if (issue.day_id && issue.day_id !== from.day_id) return { dayId: issue.day_id, position: 0 };
  return { dayId: from.day_id, position: from.position + 1 };
}
