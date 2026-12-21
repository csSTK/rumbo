import { i18n } from "../../../shared/i18n";
import type { Booking } from "../../bookings/api";
import { isTransport, type TransportPlace } from "../../bookings/transport";
import { calendarDate } from "../../../shared/dates/calendar";
import { localClock } from "./pickToday";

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
const DAY_MS = 86_400_000;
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
 * A transport booking without an end time spans the 24 h after its start.
 * Instants are converted in the booking's own zone, else the Today zone; transport between two known places uses each end's place zone.
 */
export function todaysBookings(
  bookings: Booking[],
  date: string,
  timeZone: string | null,
  places?: ReadonlyMap<string, TransportPlace>,
): TodayBooking[] {
  const out: TodayBooking[] = [];
  for (const booking of bookings) {
    if (!booking.starts_at) continue;
    const labels = labelsFor(booking.type);
    const start = new Date(booking.starts_at);
    const end = booking.ends_at ? new Date(booking.ends_at) : null;
    // Transport between two known places shows each end in its own place's zone (an arrival can be a day later: +1).
    const from = booking.start_place_id ? places?.get(booking.start_place_id) : undefined;
    const to = booking.end_place_id ? places?.get(booking.end_place_id) : undefined;
    const own = isTransport(booking) && from && to && end;
    // Otherwise the booking's own zone (rumbo-11y.27), then the Today zone.
    const ownZone = booking.timezone ?? timeZone;
    const startZone = own ? (from.timezone ?? ownZone) : ownZone;
    const endZone = own ? (to.timezone ?? ownZone) : ownZone;
    const startDate = calendarDate(start, startZone);
    const endDate = end ? calendarDate(end, endZone) : startDate;
    // A transport booking without an arrival time counts as in progress for 24 h after departure (rumbo-11y.150).
    const spanEnd = end ? endDate : isTransport(booking) ? calendarDate(new Date(start.getTime() + DAY_MS - 1), startZone) : startDate;
    const shift = own && endDate > startDate ? ` ${i18n.t("today:nextDay", { count: Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000) })}` : "";
    const parts: { label: string; minutes: number }[] = [];
    if (startDate === date) parts.push({ label: `${labels.start} ${clock(start, startZone)}`, minutes: localClock(start, startZone) });
    if (end && endDate === date) parts.push({ label: `${labels.end} ${clock(end, endZone)}${shift}`, minutes: localClock(end, endZone) });
    if (parts.length > 0) {
      out.push({ booking, label: parts.map((p) => p.label).join(" · "), sortKey: parts[0].minutes });
    } else if (startDate < date && (end ? date < spanEnd : date <= spanEnd)) {
      out.push({ booking, label: labels.ongoing, sortKey: -1 });
    }
  }
  return out.sort((a, b) => a.sortKey - b.sortKey);
}
