import type { Booking } from "../../bookings/api";
import { localClock, localDate } from "./pickToday";

export interface TodayBooking {
  booking: Booking;
  /** E.g. "Check-in 15:00", "Departs 08:40 · Arrives 11:10" or "Staying". */
  label: string;
  /** Minutes since local midnight of the first timed event; -1 for entries without a time (stays). */
  sortKey: number;
}

type Labels = { start: string; end: string; ongoing: string };
const STAY: Labels = { start: "Check-in", end: "Check-out", ongoing: "Staying" };
const TRANSPORT: Labels = { start: "Departs", end: "Arrives", ongoing: "In progress" };
const LABELS: Record<string, Labels> = {
  accommodation: STAY,
  campsite: STAY,
  car_rental: { start: "Pick-up", end: "Return", ongoing: "Rented" },
  flight: TRANSPORT,
  train: TRANSPORT,
  bus: TRANSPORT,
  ferry: TRANSPORT,
};
const GENERIC: Labels = { start: "Starts", end: "Ends", ongoing: "In progress" };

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
    const labels = LABELS[booking.type] ?? GENERIC;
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
