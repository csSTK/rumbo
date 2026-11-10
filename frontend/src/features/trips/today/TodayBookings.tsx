import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { typeLabel } from "../../bookings/api";
import { useBookings } from "../../bookings/hooks";
import { TicketView } from "../../bookings/TicketView";
import "../../bookings/bookings.css";
import { todaysBookings, type TodayBooking } from "./bookingEvents";
import type { TodaySectionProps } from "./TodaySections";

function Entry({ tripId, entry, stored }: { tripId: string; entry: TodayBooking; stored: boolean }) {
  const { booking } = entry;
  const online = useOnlineStatus();
  const [open, setOpen] = useState(false);
  return (
    <li className="today__booking">
      <Link to="/trips/$tripId/bookings/$bookingId" params={{ tripId, bookingId: booking.id }} className="today__booking-link">
        <span className="today__booking-name">{booking.provider ?? typeLabel(booking.type)}</span>
        <span className="today__booking-meta">{typeLabel(booking.type)}</span>
        <span className="today__booking-event">{entry.label}</span>
      </Link>
      {stored && (
        <button type="button" className="today__button" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide ticket" : "Show ticket"}
        </button>
      )}
      {open && <TicketView tripId={tripId} bookingId={booking.id} version={booking.version} online={online} />}
    </li>
  );
}

/** Bookings relevant today (see `todaysBookings`), read from the local store; a stored ticket opens without network. */
export function TodayBookings({ tripId, date, timeZone }: TodaySectionProps) {
  const bookings = useBookings(tripId);
  const stored = useLive(async () => new Set(await db.attachments.where("trip_id").equals(tripId).primaryKeys()), [tripId]);
  const entries = useMemo(() => (bookings ? todaysBookings(bookings, date, timeZone) : []), [bookings, date, timeZone]);
  if (!bookings) return null;
  return (
    <section className="today__bookings" aria-labelledby="today-bookings-title">
      <h2 id="today-bookings-title" className="today__section-title">Today's bookings</h2>
      {entries.length === 0 ? (
        <p className="today__done">No bookings today.</p>
      ) : (
        <ul className="today__booking-list" aria-label="Today's bookings">
          {entries.map((e) => (
            <Entry key={e.booking.id} tripId={tripId} entry={e} stored={stored?.has(e.booking.id) ?? false} />
          ))}
        </ul>
      )}
    </section>
  );
}
