import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { i18n } from "../../../shared/i18n";
import { ApiError } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useDialogFocus } from "../../../shared/ui/useDialogFocus";
import { type Day, formatDateRange, type PlaceBrief, type Lodging, type TravelStyle, type PlaceResult, placeSearchQuery, type Stay } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { isValidStayNights, MAX_STAY_NIGHTS } from "../local";
import type { TransportRow } from "../../bookings/transport";
import { rowLabel } from "./DayTransport";
import { ChevronDownIcon, ChevronUpIcon, MinusIcon, PlusIcon, TrashIcon } from "./icons";
import type { LodgingPickerMode } from "./LodgingPicker";
import type { TransportDefaults } from "./transportDefaults";
import { gapDefaults } from "./transportDefaults";
import type { useDayEdits } from "./useDayEdits";
import "../create-trip-sheet.css";

interface Props {
  stays: Stay[];
  /** All days of the trip in order: a day's number is its index here. */
  days: Day[];
  startDate: string | null;
  canEdit: boolean;
  edits: ReturnType<typeof useDayEdits>;
  /** Place search is biased to this point (the trip destination). */
  near: [number, number] | null;
  /** City trips search only cities and areas for a stay. */
  travelStyle?: TravelStyle;
  onSelectDay: (dayId: string) => void;
  /** The trip's lodgings; each is listed under the stay of its first day. */
  lodgings?: Lodging[];
  /** Transport rows per day id (see useTransportByDay); days outside a stay that have some are travel days. */
  transport?: Map<string, TransportRow[]>;
  /** Where the trip starts and ends; shown as a first "Start" and a last "Back" row (none: no rows). */
  origin?: PlaceBrief | null;
  /** Opens Add transport with these defaults (editors only; viewers get no buttons). */
  onAddTransport?: (defaults: TransportDefaults) => void;
  /** Opens the lodging picker (editors only; viewers get no buttons). */
  onLodging?: (request: { mode: LodgingPickerMode; stay: Stay; lodging?: Lodging }) => void;
}

/** ISO date `index` days after `start`, without time zone shifts. */
function dateAt(start: string, index: number): string {
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + index);
  return d.toISOString().slice(0, 10);
}

function nightsLabel(n: number): string {
  return i18n.t("day:stay.nights", { count: n });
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

/** Days grouped under their stay (place, nights, dates), with controls for editors. */
export function StayList({ stays, days, startDate, canEdit, edits, near, travelStyle, onSelectDay, lodgings = [], transport, onLodging, onAddTransport, origin = null }: Props) {
  const { t } = useTranslation("day");
  const [lowering, setLowering] = useState<Stay | null>(null);
  const [deleting, setDeleting] = useState<Stay | null>(null);
  const shown = new Set(stays.flatMap((s) => s.days.map((d) => d.id)));
  // With stays, days of no stay (or of a stay whose place is not on this device) stay reachable here.
  const unplaced = stays.length > 0 ? days.filter((d) => !shown.has(d.id)) : [];
  // A day outside any stay with transport is a travel day: listed in trip order between the stays.
  const travel = unplaced.filter((d) => !d.stay_id && (transport?.get(d.id)?.length ?? 0) > 0);
  const loose = unplaced.filter((d) => !travel.includes(d));
  const firstPosition = (stay: Stay) => Math.min(...stay.days.map((d) => d.position), Number.POSITIVE_INFINITY);
  const travelBefore = (stay: Stay | null) =>
    travel.filter((d) => {
      const next = stays.filter((s) => s.days.length > 0 && firstPosition(s) > d.position).sort((a, b) => firstPosition(a) - firstPosition(b))[0];
      return (next ?? null) === stay;
    });
  const travelSection = (stay: Stay | null) => {
    const list = travelBefore(stay);
    return list.length === 0 ? null : (
      <section key={`travel-${stay?.id ?? "end"}`} className="stay stay--travel" role="group" aria-label={t("transport.travelDays")}>
        <h3 className="stay__name">{t("transport.travelDays")}</h3>
        <ul className="transport__list">
          {list.map((d) => (
            <li key={d.id} className="stay__travel">
              <button type="button" className="day-sheet__pill" aria-label={t("stay.dayNoStay", { n: days.findIndex((x) => x.id === d.id) + 1 })} onClick={() => onSelectDay(d.id)}>
                {t("sheet.day", { n: days.findIndex((x) => x.id === d.id) + 1 })}
              </button>
              <span className="stay__meta">
                {(transport?.get(d.id) ?? []).map((r) => (
                  <span key={`${r.booking.id}-${r.role}`}>{rowLabel(t, r)}{r.role !== "overnight" && r.number ? ` · ${r.number}` : ""}</span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </section>
    );
  };

  function lower(stay: Stay) {
    const last = stay.days[stay.days.length - 1];
    if (last && last.stops.length > 0) setLowering(stay);
    else void edits.setNights(stay.id, stay.nights - 1);
  }

  const dayButton = (d: Day, label: string) => (
    <button
      key={d.id}
      type="button"
      className="day-sheet__pill"
      aria-label={label}
      onClick={() => onSelectDay(d.id)}
    >
      {t("sheet.day", { n: days.findIndex((x) => x.id === d.id) + 1 })}
    </button>
  );

  // Add transport for the gap before `next` (null: after the last stay), from the previous stay or the origin.
  const addTransport = (next: Stay | null) => {
    if (!canEdit || !onAddTransport) return null;
    const d = gapDefaults(stays, next, origin, startDate);
    return (
      <button
        type="button"
        className="lodging-list__add stay__add-transport"
        aria-label={d.from && d.to ? t("addTransport.entryBetween", { from: d.from.name, to: d.to.name }) : t("addTransport.entry")}
        onClick={() => onAddTransport(d)}
      >
        <PlusIcon />
        {t("addTransport.entry")}
      </button>
    );
  };

  const originRow = (kind: "start" | "end") =>
    origin && (
      <section className="stay stay--origin" role="group" aria-label={t(`origin.${kind}`, { place: origin.name })}>
        <h3 className="stay__name">{t(`origin.${kind}`, { place: origin.name })}</h3>
        {addTransport(kind === "start" ? (stays.find((s) => s.days.length > 0) ?? null) : null)}
      </section>
    );

  return (
    <div className="stay-list">
      {originRow("start")}
      {stays.map((stay, i) => {
        const range = rangeLabel(stay, days, startDate);
        return (
          <Fragment key={stay.id}>
            {i > 0 && stay.days.length > 0 && addTransport(stay)}
            {travelSection(stay)}
            <section className="stay" role="group" aria-label={t("stay.group", { place: stay.place.name })}>
              <div className="stay__head">
                <div className="stay__text">
                  <h3 className="stay__name">{stay.place.name}</h3>
                  <p className="stay__meta">
                    <span>{nightsLabel(stay.nights)}</span>
                    {range && <span>{range}</span>}
                  </p>
                </div>
                {canEdit && (
                  <div className="stay__controls">
                    <button
                      type="button"
                      className="stay__icon"
                      aria-label={t("stay.fewer", { place: stay.place.name })}
                      disabled={stay.nights <= 1}
                      onClick={() => lower(stay)}
                    >
                      <MinusIcon />
                    </button>
                    <button
                      type="button"
                      className="stay__icon"
                      aria-label={t("stay.more", { place: stay.place.name })}
                      disabled={stay.nights >= MAX_STAY_NIGHTS}
                      onClick={() => void edits.setNights(stay.id, stay.nights + 1)}
                    >
                      <PlusIcon />
                    </button>
                    <button
                      type="button"
                      className="stay__icon"
                      aria-label={t("stay.moveUp", { place: stay.place.name })}
                      disabled={i === 0}
                      onClick={() => void edits.moveStay(stay.id, i - 1)}
                    >
                      <ChevronUpIcon />
                    </button>
                    <button
                      type="button"
                      className="stay__icon"
                      aria-label={t("stay.moveDown", { place: stay.place.name })}
                      disabled={i === stays.length - 1}
                      onClick={() => void edits.moveStay(stay.id, i + 1)}
                    >
                      <ChevronDownIcon />
                    </button>
                    <button
                      type="button"
                      className="stay__icon stay__icon--danger"
                      aria-label={t("stay.deleteLabel", { place: stay.place.name })}
                      onClick={() => setDeleting(stay)}
                    >
                      <TrashIcon />
                    </button>
                  </div>
                )}
              </div>
              <div className="stay__days">{stay.days.map((d) => dayButton(d, t("stay.dayIn", { n: days.findIndex((x) => x.id === d.id) + 1, place: stay.place.name })))}</div>
              {lodgings.some((l) => l.days[0]?.stay_id === stay.id) && (
              <ul className="lodging-list" aria-label={t("lodging.listLabel", { place: stay.place.name })}>
                {lodgings
                  .filter((l) => l.days[0]?.stay_id === stay.id)
                  .map((l) => (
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
                          <button type="button" className="stay__icon stay__icon--danger" aria-label={t("lodging.removeOf", { name: l.place.name })} onClick={() => void edits.removeLodging(l.id)}>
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
                  {t(travelStyle === "city_trip" ? "lodging.addHotel" : "lodging.addPlace")}
                </button>
              )}
            </section>
          </Fragment>
        );
      })}

      {travelSection(null)}

      {loose.length > 0 && (
        <section className="stay" role="group" aria-label={t("stay.other")}>
          <h3 className="stay__name">{t("stay.other")}</h3>
          <div className="stay__days">
            {loose.map((d) => dayButton(d, t("stay.dayNoStay", { n: days.findIndex((x) => x.id === d.id) + 1 })))}
          </div>
        </section>
      )}

      {originRow("end")}

      {canEdit && <AddStay near={near} cityOnly={travelStyle === "city_trip"} onAdd={(place, nights) => void edits.addStay(place, nights)} />}

      {lowering && (
        <ConfirmDialog
          title={t("stay.fewerTitle", { place: lowering.place.name })}
          message={(() => {
            const n = lowering.days[lowering.days.length - 1]?.stops.length ?? 0;
            return t("stay.fewerMessage", { count: n });
          })()}
          confirmLabel={t("stay.removeNight")}
          onCancel={() => setLowering(null)}
          onConfirm={() => {
            void edits.setNights(lowering.id, lowering.nights - 1);
            setLowering(null);
          }}
        />
      )}

      {deleting && (
        <DeleteStayDialog
          stay={deleting}
          onCancel={() => setDeleting(null)}
          onDelete={(deleteDays) => {
            void edits.removeStay(deleting.id, deleteDays);
            setDeleting(null);
          }}
        />
      )}
    </div>
  );
}

/** Asks what happens to the days of a deleted stay; Cancel has focus so Enter never deletes. */
function DeleteStayDialog({
  stay,
  onCancel,
  onDelete,
}: {
  stay: Stay;
  onCancel: () => void;
  onDelete: (deleteDays: boolean) => void;
}) {
  const { t } = useTranslation("day");
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, { onClose: onCancel, initialFocus: cancelRef });
  const stops = stay.days.reduce((n, d) => n + d.stops.length, 0);

  return createPortal(
    <div className="sheet-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        className="sheet"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="stay-delete-title"
        aria-describedby="stay-delete-message"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="stay-delete-title" className="sheet__title">
          {t("stay.deleteTitle", { place: stay.place.name })}
        </h2>
        <p id="stay-delete-message" className="sheet__text">
          {stay.days.length === 0
            ? t("stay.deleteNoDays")
            : t("stay.deleteMessage", {
                days: t("stay.dayCount", { count: stay.days.length }),
                stops: t("stay.stopCount", { count: stops }),
              })}
        </p>
        <div className="sheet__actions stay__dialog-actions">
          <button ref={cancelRef} type="button" className="sheet__button sheet__button--quiet" onClick={onCancel}>
            {t("stay.cancel")}
          </button>
          <button type="button" className="sheet__button sheet__button--quiet" onClick={() => onDelete(false)}>
            {t("stay.keepDays")}
          </button>
          {stay.days.length > 0 && (
            <button type="button" className="sheet__button sheet__button--danger" onClick={() => onDelete(true)}>
              {t("stay.deleteDays")}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Place search plus a nights count: picking a result appends the stay with that many days. */
function AddStay({
  near,
  cityOnly,
  onAdd,
}: {
  near: [number, number] | null;
  cityOnly: boolean;
  onAdd: (place: PlaceResult, nights: number) => void;
}) {
  const { t } = useTranslation("day");
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [nights, setNights] = useState("1");
  const id = useId();
  const online = useOnlineStatus();

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);

  const enabled = online && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, near, null, cityOnly ? "settlement" : null), enabled });
  const count = Number(nights);
  const valid = isValidStayNights(count);
  const tooMany = Number.isInteger(count) && count > MAX_STAY_NIGHTS;

  return (
    <div className="add-stop">
      <label htmlFor={id} className="add-stop__label">
        {t("stay.add")}
      </label>
      <div className="stay__add">
        <input
          id={id}
          type="search"
          className="add-stop__input"
          aria-label={t("stay.searchPlace")}
          placeholder={t("stay.placeholder")}
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoComplete="off"
          disabled={!online}
        />
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_STAY_NIGHTS}
          step={1}
          className="add-stop__input stay__nights"
          aria-label={t("stay.nightsLabel")}
          value={nights}
          onChange={(e) => setNights(e.target.value)}
        />
      </div>
      {cityOnly && <p className="day-sheet__hint">{t("stay.cityHint")}</p>}
      {!online && <p className="day-sheet__hint">{t("stay.needsConnection")}</p>}
      {enabled && !valid && (
        <p className="day-sheet__hint">
          {tooMany ? t("stay.tooManyNights", { max: MAX_STAY_NIGHTS }) : t("stay.needsNight")}
        </p>
      )}
      {enabled && results.isError && (
        <p role="alert" className="day-sheet__notice">
          {results.error instanceof ApiError && results.error.status === 503
            ? t("stay.notSetUp")
            : t("stay.failed")}
        </p>
      )}
      {enabled && results.data?.length === 0 && <p className="day-sheet__hint">{t("stay.noPlaces")}</p>}
      <div className="add-stop__results">
        {enabled &&
          results.data?.map((p) => (
            <button
              key={p.id}
              type="button"
              className="add-stop__result"
              aria-label={t("stay.addAs", { name: p.name })}
              disabled={!valid}
              onClick={() => {
                onAdd(p, count);
                setText("");
                setQ("");
              }}
            >
              <span className="stop-row__text">
                <span className="stop-row__name">{p.name}</span>
                <span className="stop-row__meta">{p.address ?? p.country_code}</span>
              </span>
              <PlusIcon />
            </button>
          ))}
      </div>
    </div>
  );
}
