import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../../../shared/i18n";
import { type Day, formatDateRange, type Lodging, type Stay } from "../api";
import { MAX_STAY_NIGHTS } from "../local";
import { ChevronDownIcon, ChevronUpIcon, MinusIcon, PlusIcon, TrashIcon } from "../day/icons";
import type { LodgingPickerMode } from "../day/LodgingPicker";
import { priceTier, tierSymbol } from "../../../shared/priceLevel/priceLevel";
import { stayCountry } from "../../essentials/tripCountries";
import { dateAt } from "./dayMeta";

interface Props {
  stay: Stay;
  /** The stay's number in the trip (1-based). */
  number: number;
  /** All days of the trip: a day's number is its index here. */
  days: Day[];
  startDate: string | null;
  isFirst: boolean;
  isLast: boolean;
  canEdit: boolean;
  city: boolean;
  /** The lodgings that start in this stay. */
  lodgings: Lodging[];
  /** The nights minus is looking at the last day: it shows as busy and plus waits. */
  pending?: boolean;
  onFewer: () => void;
  onMore: () => void;
  onMove: (to: "up" | "down") => void;
  onDelete: () => void;
  onLodging?: (request: { mode: LodgingPickerMode; stay: Stay; lodging?: Lodging }) => void;
  onRemoveLodging: (id: string) => void;
  /** The stay's day rows. */
  children: ReactNode;
}

/** "Dec 1 – Dec 3, 2026" with trip dates, else "Day 1–3". */
function rangeLabel(stay: Stay, days: Day[], startDate: string | null): string | null {
  const numbers = stay.days.map((d) => days.findIndex((x) => x.id === d.id)).filter((i) => i >= 0);
  if (numbers.length === 0) return null;
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  if (startDate) return formatDateRange(dateAt(startDate, first), dateAt(startDate, last));
  return first === last ? i18n.t("day:sheet.day", { n: first + 1 }) : i18n.t("day:stay.dayRange", { first: first + 1, last: last + 1 });
}

/** "Night 1" / "Night 1–3": the lodging's days counted within the stay. */
function lodgingNights(lodging: Lodging, stay: Stay): string {
  const numbers = lodging.days.map((d) => stay.days.findIndex((x) => x.id === d.id) + 1).filter((n) => n > 0);
  if (numbers.length === 0) return "";
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  return first === last ? i18n.t("day:lodging.night", { n: first }) : i18n.t("day:lodging.nightRange", { first, last });
}

/** One stay: header with number, place, nights stepper and actions, its lodgings (or Add hotel), then its day rows. */
export function StaySection({ stay, number, days, startDate, isFirst, isLast, canEdit, city, lodgings, pending = false, onFewer, onMore, onMove, onDelete, onLodging, onRemoveLodging, children }: Props) {
  const { t } = useTranslation(["day", "trips"]);
  const tier = priceTier(stayCountry(stay.place));
  const range = rangeLabel(stay, days, startDate);
  return (
    <section className="stay" role="group" aria-label={t("stay.group", { place: stay.place.name })} data-stay-id={stay.id}>
      <div className="stay__head">
        <span className="stay__number" aria-hidden="true">
          {number}
        </span>
        <div className="stay__text">
          <h3 className="stay__name">{stay.place.name}</h3>
          <p className="stay__meta">
            <span>{t("stay.nights", { count: stay.nights })}</span>
            {range && <span>{range}</span>}
            {tier && (
              <span className="stay__tier" role="img" aria-label={t("trips:priceLevel.label", { n: tier })}>
                {tierSymbol(tier)}
              </span>
            )}
          </p>
        </div>
        {canEdit && (
          <div className="stay__controls">
            <button type="button" className="stay__icon" aria-label={t("stay.fewer", { place: stay.place.name })} disabled={stay.nights <= 1} aria-busy={pending || undefined} onClick={onFewer}>
              <MinusIcon />
            </button>
            <button type="button" className="stay__icon" aria-label={t("stay.more", { place: stay.place.name })} disabled={stay.nights >= MAX_STAY_NIGHTS} aria-disabled={pending || undefined} onClick={pending ? undefined : onMore}>
              <PlusIcon />
            </button>
            <button type="button" className="stay__icon" aria-label={t("stay.moveUp", { place: stay.place.name })} disabled={isFirst} onClick={() => onMove("up")}>
              <ChevronUpIcon />
            </button>
            <button type="button" className="stay__icon" aria-label={t("stay.moveDown", { place: stay.place.name })} disabled={isLast} onClick={() => onMove("down")}>
              <ChevronDownIcon />
            </button>
            <button type="button" className="stay__icon stay__icon--danger" aria-label={t("stay.deleteLabel", { place: stay.place.name })} onClick={onDelete}>
              <TrashIcon />
            </button>
          </div>
        )}
      </div>
      {lodgings.length > 0 && (
        <ul className="lodging-list" aria-label={t("lodging.listLabel", { place: stay.place.name })}>
          {lodgings.map((l) => (
            <li key={l.id} className="lodging-list__item">
              <div className="lodging-list__text">
                <span className="lodging-list__name">{l.place.name}</span>
                <span className="stay__meta">{lodgingNights(l, stay)}</span>
              </div>
              {canEdit && onLodging && (
                <div className="lodging-list__actions">
                  <button type="button" className="lodging-list__button" aria-label={t("lodging.changePlaceOf", { name: l.place.name })} onClick={() => onLodging({ mode: "place", stay, lodging: l })}>
                    {t("lodging.changePlace")}
                  </button>
                  <button type="button" className="lodging-list__button" aria-label={t("lodging.changeNightsOf", { name: l.place.name })} onClick={() => onLodging({ mode: "nights", stay, lodging: l })}>
                    {t("lodging.changeNights")}
                  </button>
                  <button type="button" className="stay__icon stay__icon--danger" aria-label={t("lodging.removeOf", { name: l.place.name })} onClick={() => onRemoveLodging(l.id)}>
                    <TrashIcon />
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && onLodging && (
        <button type="button" className="lodging-list__add" onClick={() => onLodging({ mode: "add", stay })}>
          <PlusIcon />
          {t(city ? "lodging.addHotel" : "lodging.addPlace")}
        </button>
      )}
      <ul className="itinerary__days">{children}</ul>
    </section>
  );
}
