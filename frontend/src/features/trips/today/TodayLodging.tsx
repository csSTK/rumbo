import { useTranslation } from "react-i18next";
import { NewTabHint } from "../../../shared/ui/NewTabHint";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useBookings } from "../../bookings/hooks";
import type { Lodging } from "../api";
import { useDays } from "../hooks";
import { readLodgings } from "../local";
import { type LodgingEvent, lodgingToday } from "./lodgingToday";
import { mapsUrl } from "./pickToday";
import type { TodaySectionProps } from "./TodaySections";

/** "15:00" from a stored "15:00" / "15:00:00"; null for anything else. */
function clock(value: unknown): string | null {
  return typeof value === "string" && /^\d{2}:\d{2}/.test(value) ? value.slice(0, 5) : null;
}

function Row({ event, address, checkIn }: { event: LodgingEvent; address: string | null; checkIn: string | null }) {
  const { t } = useTranslation("today");
  const { place } = event.lodging;
  const label =
    event.kind === "check-out"
      ? t("lodging.checkOut")
      : event.kind === "check-in"
        ? checkIn
          ? t("lodging.checkInAt", { time: checkIn })
          : t("lodging.checkIn")
        : t("lodging.night", { n: event.n, total: event.total });
  const url = mapsUrl(place.latitude, place.longitude);
  const body = (
    <>
      <span className="today__lodging-event">{label}</span>
      <span className="today__lodging-name">{place.name}</span>
      {address && <span className="today__lodging-address">{address}</span>}
    </>
  );
  return (
    <li className="today__lodging-row">
      {url ? (
        <a className="today__lodging-link" href={url} target="_blank" rel="noopener noreferrer">
          {body}
          <NewTabHint />
        </a>
      ) : (
        <div className="today__lodging-link">{body}</div>
      )}
    </li>
  );
}

/** Tonight's lodging with check-in, check-out or night n of N, from the local store only. */
export function TodayLodging({ tripId, day }: TodaySectionProps) {
  const { t } = useTranslation("today");
  const days = useDays(tripId);
  const lodgings = useLive(() => readLodgings(db, tripId), [tripId]);
  const bookings = useBookings(tripId);
  const events = days && lodgings && day ? lodgingToday(lodgings, days, day) : [];
  const placeIds = events.map((e) => e.lodging.place_id).join(",");
  const addresses = useLive(async () => {
    const rows = await db.places.bulkGet(placeIds ? placeIds.split(",") : []);
    return new Map(rows.map((p) => [p?.id, (p?.address as string | null | undefined) ?? null]));
  }, [placeIds]);
  if (events.length === 0) return null;
  const checkInTime = (l: Lodging) => {
    const booking = l.booking_id ? bookings?.find((b) => b.id === l.booking_id) : undefined;
    return booking?.type === "accommodation" ? clock(booking.details?.check_in_time) : null;
  };
  return (
    <section className="today__lodging" aria-labelledby="today-lodging-title">
      <h2 id="today-lodging-title" className="today__section-title">{t("lodging.title")}</h2>
      <ul className="today__lodging-list">
        {events.map((e) => (
          <Row key={e.kind} event={e} address={addresses?.get(e.lodging.place_id) ?? null} checkIn={checkInTime(e.lodging)} />
        ))}
      </ul>
    </section>
  );
}
