import { dayHours, isOpen } from "../../../shared/hours/openingHours";
import { isConfirmedOpen } from "./confirmed";

interface TimedStop {
  planned_arrival: string | null;
  hours_confirmed_for?: string | null;
  place: { name: string; opening_hours?: string | null };
}

/**
 * The first timed stop of a dated day when it arrives while its place is closed but opens later
 * that day: its name and the next opening time (HH:MM). Null for unknown hours, an arrival during
 * opening hours, a place closed for the rest of the day, a stop confirmed open for that date, or no
 * timed stop. Pure and offline.
 */
export function opensLater(stops: TimedStop[], date: string, holiday: boolean): { name: string; time: string } | null {
  const first = stops.find((s) => s.planned_arrival);
  const rule = first?.place.opening_hours?.trim();
  if (!first?.planned_arrival || !rule || isConfirmedOpen(first, date)) return null;
  const arrival = first.planned_arrival.slice(0, 5);
  if (isOpen(rule, `${date}T${arrival}`, holiday) !== false) return null;
  const hours = dayHours(rule, date, holiday);
  if (hours.kind !== "open") return null;
  const next = hours.intervals.find(([from]) => from > arrival);
  return next ? { name: first.place.name, time: next[0] } : null;
}
