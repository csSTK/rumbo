import { useTranslation } from "react-i18next";
import type { Booking } from "../../bookings/api";
import type { TransportRow } from "../../bookings/transport";
import { useFormatters } from "../../../shared/i18n";
import type { Day } from "../api";
import { rowLabel } from "../day/DayTransport";
import { PlusIcon, WarningIcon } from "../day/icons";
import type { TransportDefaults } from "../day/transportDefaults";
import { CheapTransportLinks } from "../day/CheapTransportLinks";
import { dateAt } from "./dayMeta";

/** One booked transfer: its departure and arrival rows (local times in the places' zones) and the departure date. */
export interface TransferItem {
  booking: Booking;
  departs?: TransportRow;
  arrives?: TransportRow;
  /** YYYY-MM-DD of the departure; null without trip dates. */
  date: string | null;
}

/** Groups the rows of a gap (see gapRows) into one item per booking, in trip order. */
export function transferItems(rows: { day: Day; row: TransportRow }[], days: Day[], startDate: string | null): TransferItem[] {
  const items = new Map<string, TransferItem>();
  for (const { day, row } of rows) {
    const date = startDate ? dateAt(startDate, days.findIndex((d) => d.id === day.id)) : null;
    const item = items.get(row.booking.id) ?? { booking: row.booking, date: null };
    if (row.role === "departs") Object.assign(item, { departs: row, date });
    else if (row.role === "arrives") {
      item.arrives = row;
      // An arrival-only booking is dated by the arrival day; a departure date wins.
      if (!item.departs) item.date ??= date;
    } else item.date ??= date;
    items.set(row.booking.id, item);
  }
  return [...items.values()];
}

/** A transfer between two stays or to and from the trip origin: the booked transport, or a warning with Add for editors. */
export function TransferBar({ items, defaults, canEdit, onAdd, cheapTransport }: {
  items: TransferItem[];
  defaults: TransportDefaults;
  canEdit: boolean;
  onAdd?: (defaults: TransportDefaults) => void;
  /** Set for a transfer between two stays of a city or backpacking trip: offers cheap-transport search links for the given date (null: no date). */
  cheapTransport?: { date: string | null };
}) {
  const { t } = useTranslation("day");
  const { formatDate } = useFormatters();
  const names = { from: defaults.from?.name ?? "", to: defaults.to?.name ?? "" };
  const known = defaults.from && defaults.to;
  return (
    <div className="transfer" data-open={items.length === 0 ? "" : undefined} role="group" aria-label={known ? t("transfer.label", names) : t("transfer.labelUnknown")}>
      {items.length === 0 ? (
        <>
          <p className="transfer__text transfer__text--warning">
            <span aria-hidden="true" className="transfer__icon"><WarningIcon /></span>
            <span className="visually-hidden">{t("transfer.warningPrefix")}</span>
            {known ? t("transfer.missing", names) : t("transfer.missingUnknown")}
          </p>
          {canEdit && onAdd && (
            <button
              type="button"
              className="transfer__add"
              aria-label={known ? t("addTransport.entryBetween", names) : t("addTransport.entry")}
              onClick={() => onAdd(defaults)}
            >
              <PlusIcon />
              {t("addTransport.entry")}
            </button>
          )}
        </>
      ) : (
        <ul className="transfer__list">
          {items.map((item) => {
            const number = (item.departs ?? item.arrives)?.number;
            return (
              <li key={item.booking.id} className="transfer__item">
                <span className="transfer__mode">
                  {t(`addTransport.types.${item.booking.type}`, { defaultValue: item.booking.type })}
                  {number ? ` ${number}` : ""}
                </span>
                {item.date && <span className="transfer__date">{formatDate(item.date)}</span>}
                <span className="transfer__times">
                  {[item.departs, item.arrives].filter((r): r is TransportRow => !!r).map((r) => rowLabel(t, r)).join(" · ")}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {cheapTransport && defaults.from && defaults.to && (
        <CheapTransportLinks
          from={{ name: defaults.from.name, lat: defaults.from.latitude, lon: defaults.from.longitude }}
          to={{ name: defaults.to.name, lat: defaults.to.latitude, lon: defaults.to.longitude }}
          date={cheapTransport.date}
        />
      )}
    </div>
  );
}
