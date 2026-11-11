import { i18n } from "../../../shared/i18n";
import type { Booking } from "../../bookings/api";
import { localClock, localDate } from "./pickToday";

export interface TodayBooking {
  booking: Booking;
  /** E.g. "Check-in 15:00", "Departs 08:40 · Arrives 11:10" or "Staying". */
  label: string;
  /** Minutes since local midnight of the first timed event; -1 for entries without a time (stays). */
  sortKey: number;
}

/** Catalog group (today:events.<group>) per booking type; anything else is "generic". */
const GROUP: Record<string, string> = {
  accommodation: "stay",
  campsite: "stay",
  car_rental: "rental",
  flight: "transport",
  train: "transport",
  bus: "transport",
  ferry: "transport",
};
type Labels = { start: string; end: string; ongoing: string };
function labelsFor(type: string): Labels {
  const group = GROUP[type] ?? "generic";
  return {
    start: i18n.t(`today:events.${group}.start`),
    end: i18n.t(`today:events.${group}.end`),
    ongoing: i18n.t(`today:events.${group}.ongoing`),
  };
}

function clock(now: Date, zone: string | null): string {
  const m = localClock(now, zone);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * The bookings relevant on `date` (YYYY-MM-DD in `timeZone`, device zone when null), in time order.
 * A booking shows when its start (check-in, departure, start) or its end (check-out, arrival, end) falls on
 * that date, or when it spans the date (a stay, a rental) without either; those carry no time and come first.
 * Instants are converted with the Today zone, never the zone of the booking's own place (rumbo-11y.27).
 */
export function todaysBookings(bookings: Booking[], date: string, timeZone: string | null): TodayBooking[] {
  const out: TodayBooking[] = [];
  for (const booking of bookings) {
    if (!booking.starts_at) continue;
    const labels = labelsFor(booking.type);
    const start = new Date(booking.starts_at);
    const end = booking.ends_at ? new Date(booking.ends_at) : null;
    const startDate = localDate(start, timeZone);
    const endDate = end ? localDate(end, timeZone) : startDate;
    const parts: { label: string; minutes: number }[] = [];
    if (startDate === date) parts.push({ label: `${labels.start} ${clock(start, timeZone)}`, minutes: localClock(start, timeZone) });
    if (end && endDate === date) parts.push({ label: `${labels.end} ${clock(end, timeZone)}`, minutes: localClock(end, timeZone) });
    if (parts.length > 0) {
      out.push({ booking, label: parts.map((p) => p.label).join(" · "), sortKey: parts[0].minutes });
    } else if (startDate < date && date < endDate) {
      out.push({ booking, label: labels.ongoing, sortKey: -1 });
    }
  }
  return out.sort((a, b) => a.sortKey - b.sortKey);
}
