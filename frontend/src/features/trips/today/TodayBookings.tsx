import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { attachmentVersion } from "../../../shared/offline/attachments";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { typeLabel } from "../../bookings/api";
import { useBookings } from "../../bookings/hooks";
import { isMine, useMineFilter, useMyId } from "../../bookings/mine";
import { ScopeToggle } from "../../bookings/ScopeToggle";
import { TicketView } from "../../bookings/TicketView";
import { bookingTitle, type TransportPlace } from "../../bookings/transport";
import { useTransportStatuses, type TransportStatus } from "../../bookings/transportStatus";
import { TransportStatusBadge } from "../../bookings/TransportStatusBadge";
import { useTransportPlaces } from "../day/useTransport";
import { todaysBookings, type TodayBooking } from "./bookingEvents";
import type { TodaySectionProps } from "./TodaySections";

function Entry({ tripId, entry, stored, status, places }: { tripId: string; entry: TodayBooking; stored: boolean; status?: TransportStatus; places?: ReadonlyMap<string, TransportPlace> }) {
  const { t } = useTranslation("today");
  const { booking } = entry;
  const online = useOnlineStatus();
  const [open, setOpen] = useState(false);
  return (
    <li className="today__booking">
      <Link to="/trips/$tripId/bookings/$bookingId" params={{ tripId, bookingId: booking.id }} className="today__booking-link">
        <span className="today__booking-name">{bookingTitle(booking, places)}</span>
        <span className="today__booking-meta">{typeLabel(booking.type)}</span>
        <span className="today__booking-event">{entry.label}</span>
      </Link>
      {status && <TransportStatusBadge status={status} booking={booking} />}
      {stored && (
        <button type="button" className="today__button" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? t("bookings.hide") : t("bookings.show")}
        </button>
      )}
      {open && <TicketView tripId={tripId} bookingId={booking.id} version={attachmentVersion(booking)} online={online} />}
    </li>
  );
}

/** Bookings relevant today (see `todaysBookings`), read from the local store; a stored ticket opens without network. */
export function TodayBookings({ tripId, date, timeZone }: TodaySectionProps) {
  const { t, i18n } = useTranslation("today");
  const bookings = useBookings(tripId);
  const me = useMyId();
  const [mine, setMine] = useMineFilter(tripId);
  const places = useTransportPlaces();
  const statuses = useTransportStatuses(tripId);
  const stored = useLive(async () => new Set(await db.attachments.where("trip_id").equals(tripId).primaryKeys()), [tripId]);
  // Mine waits for the user id: showing everyone meanwhile would contradict the toggle.
  const scopeReady = !mine || me !== undefined;
  const entries = useMemo(() => (bookings && scopeReady ? todaysBookings(mine && me ? bookings.filter((b) => isMine(b, me)) : bookings, date, timeZone, places) : []), // eslint-disable-next-line react-hooks/exhaustive-deps -- labels depend on the active language
    [bookings, mine, me, date, timeZone, places, i18n.language]);
  if (!bookings) return null;
  return (
    <section className="today__bookings" aria-labelledby="today-bookings-title">
      <h2 id="today-bookings-title" className="today__section-title">{t("bookings.title")}</h2>
      {bookings.length > 0 && <ScopeToggle mine={mine} onChange={setMine} />}
      {!scopeReady ? (
        <div aria-busy="true" />
      ) : entries.length === 0 ? (
        <p className="today__done">{t("bookings.none")}</p>
      ) : (
        <ul className="today__booking-list" aria-label={t("bookings.title")}>
          {entries.map((e) => (
            <Entry key={e.booking.id} tripId={tripId} entry={e} stored={stored?.has(e.booking.id) ?? false} status={statuses?.get(e.booking.id)} places={places} />
          ))}
        </ul>
      )}
    </section>
  );
}
