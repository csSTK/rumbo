import type { Day, Lodging } from "../api";

export type LodgingEvent =
  | { kind: "check-out"; lodging: Lodging }
  | { kind: "check-in"; lodging: Lodging }
  | { kind: "night"; lodging: Lodging; n: number; total: number };

/**
 * What today's lodging situation is, in display order: check-out of yesterday's lodging when it differs
 * from today's (or today has none), then tonight's lodging as check-in (its first day) or night n of N.
 * `days` are the trip's days in order; a lodging's nights are its days.
 */
export function lodgingToday(lodgings: Lodging[], days: Day[], today: Day): LodgingEvent[] {
  const out: LodgingEvent[] = [];
  const at = (day: Day | undefined) => (day ? lodgings.find((l) => l.days.some((d) => d.id === day.id)) : undefined);
  const index = days.findIndex((d) => d.id === today.id);
  const prev = at(index > 0 ? days[index - 1] : undefined);
  const tonight = at(today);
  if (prev && prev.id !== tonight?.id) out.push({ kind: "check-out", lodging: prev });
  if (tonight) {
    const n = tonight.days.findIndex((d) => d.id === today.id) + 1;
    out.push(n === 1 ? { kind: "check-in", lodging: tonight } : { kind: "night", lodging: tonight, n, total: tonight.days.length });
  }
  return out;
}
