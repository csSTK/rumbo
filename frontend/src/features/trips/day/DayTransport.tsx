import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { TransportRow } from "../../bookings/transport";

/** "Departs 18:40" / "Arrives 10:55 +1": the role with the local time and the day shift of an arrival. */
export function rowLabel(t: (key: string, o?: Record<string, unknown>) => string, row: TransportRow): string {
  if (row.role === "overnight") return overnightLabel(t, row);
  const time = row.role === "arrives" && row.dayOffset > 0 ? `${row.localTime} ${t("transport.nextDay", { count: row.dayOffset })}` : row.localTime;
  return t(row.role === "arrives" ? "transport.arrives" : "transport.departs", { time });
}

/** "Overnight flight LH 720". */
export function overnightLabel(t: (key: string, o?: Record<string, unknown>) => string, row: TransportRow): string {
  const label = t(`transport.overnight.${row.booking.type}`);
  return row.number ? `${label} ${row.number}` : label;
}

export function TravelDayBadge() {
  const { t } = useTranslation("day");
  return <span className="transport__badge">{t("transport.travelDay")}</span>;
}

/** Flights, trains, buses and ferries of one day; each row opens its booking. */
export function DayTransport({ tripId, rows, travelDay }: { tripId: string; rows: TransportRow[]; travelDay: boolean }) {
  const { t } = useTranslation("day");
  if (rows.length === 0) return null;
  return (
    <section className="transport" aria-label={t("transport.title")}>
      <div className="transport__head">
        <h3 className="transport__title">{t("transport.title")}</h3>
        {travelDay && <TravelDayBadge />}
      </div>
      <ul className="transport__list">
        {rows.map((row) => (
          <li key={`${row.booking.id}-${row.role}`}>
            <Link to="/trips/$tripId/bookings/$bookingId" params={{ tripId, bookingId: row.booking.id }} className="transport__row">
              <span className="transport__what">
                {rowLabel(t, row)}
                {row.role !== "overnight" && (row.role === "arrives" ? row.toName : row.fromName) ? ` ${row.role === "arrives" ? row.toName : row.fromName}` : ""}
              </span>
              {row.role === "overnight" ? (
                <span className="transport__meta">{t("transport.route", { from: row.fromName ?? "", to: row.toName ?? "" })}</span>
              ) : (
                row.number && <span className="transport__meta">{row.number}</span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
