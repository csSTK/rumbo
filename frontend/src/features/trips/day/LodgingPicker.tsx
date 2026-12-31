import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { anyErrorText } from "../../../shared/api/errorText";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { AsyncListState } from "../../../shared/ui/AsyncListState";
import { Sheet } from "../../../shared/ui/Sheet";
import { type AccommodationResult, type Bbox, type Day, type Lodging, type PlaceResult } from "../api";
import { isLodgingBooking } from "../../bookings/lodging";
import type { Booking } from "../../bookings/api";
import { weekdayDate } from "../../bookings/dates";
import { ConfirmDialog } from "../ConfirmDialog";
import { useTrip } from "../hooks";
import { dateOfPosition } from "./transportDefaults";
import { useAccommodationSearch } from "./useAccommodationSearch";
import type { LodgingEdit } from "../local";
import "../create-trip-sheet.css";
import "./day.css";

/** What the picker does: add a lodging (search, then nights), change a place (search only) or change the nights (no search). */
export type LodgingPickerMode = "add" | "place" | "nights";

interface Props {
  mode: LodgingPickerMode;
  /** All days of the trip in order. */
  days: Day[];
  lodgings: Lodging[];
  /** The lodging being changed (modes place and nights). */
  lodging?: Lodging;
  /** The day the picker was opened on; add mode preselects the free nights of its stay run (see defaultNights). */
  anchorDayId: string;
  /** Search centre: the day's stay place, else its last stop, else the trip destination. */
  near: [number, number] | null;
  /** City trips only: the stay place's area. */
  bbox: Bbox | null;
  /** The trip's bookings; the optional Booking select lists the accommodation and campsite ones. */
  bookings?: Booking[];
  onAdd: (place: PlaceResult, dayIds: string[], bookingId: string | null) => void;
  onUpdate: (lodgingId: string, edit: LodgingEdit) => void;
  onClose: () => void;
}

/** The nights to preselect when adding: the free nights of the stay the opened day belongs to (the run holding that day, else the first run); the opened day alone when outside any stay or when every night of the stay is already lodged. */
function defaultNights(days: Day[], opened: string): { first: string; last: string } {
  const day = days.find((d) => d.id === opened);
  if (!day?.stay_id) return { first: opened, last: opened };
  const stayDays = days.filter((d) => d.stay_id === day.stay_id);
  const runs: Day[][] = [];
  for (const d of stayDays) {
    if (d.lodging_id) continue;
    const run = runs[runs.length - 1];
    if (run && days.indexOf(run[run.length - 1]) === days.indexOf(d) - 1) run.push(d);
    else runs.push([d]);
  }
  const run = runs.find((r) => r.some((d) => d.id === opened)) ?? runs[0];
  return run ? { first: run[0].id, last: run[run.length - 1].id } : { first: opened, last: opened };
}

const KINDS = ["hotel", "hostel", "guest_house", "camp_site", "caravan_site", "motel", "apartment", "chalet", "address"];

/** The two-step picker: find the place by name, then choose the consecutive nights it covers. */
export function LodgingPicker({ mode, days, lodgings, lodging, anchorDayId, near, bbox, bookings, onAdd, onUpdate, onClose }: Props) {
  const { t } = useTranslation("day");
  const [picked, setPicked] = useState<AccommodationResult | null>(null);
  const startDate = useTrip(days[0]?.trip_id ?? lodging?.trip_id ?? "").data?.start_date ?? null;
  const initial = defaultNights(days, anchorDayId);
  const [first, setFirst] = useState(lodging && mode === "nights" ? lodging.days[0].id : initial.first);
  const [last, setLast] = useState(lodging && mode === "nights" ? lodging.days[lodging.days.length - 1].id : initial.last);
  const nightLabel = (d: Day) => {
    const date = dateOfPosition(startDate, d.position);
    const n = index(d.id) + 1;
    return date ? t("lodging.nightDated", { n, date: weekdayDate(new Date(`${date}T00:00:00`)) }) : t("lodging.night", { n });
  };
  const [asking, setAsking] = useState(false);
  const loaded = bookings !== undefined;
  const lodgingBookings = (bookings ?? []).filter(isLodgingBooking);
  const startBooking = (mode === "nights" && lodging?.booking_id && lodgingBookings.some((b) => b.id === lodging.booking_id) ? lodging.booking_id : "");
  // null until the user touches the select, so a list that loads late never reads as "No booking".
  const [chosen, setChosen] = useState<string | null>(null);
  const bookingId = chosen ?? startBooking;
  // Only a loaded list lacking the linked booking proves the link is dead (then save clears it).
  const deadLink = loaded && mode === "nights" && !!lodging?.booking_id && !startBooking;
  const bookingChange = chosen !== null ? (chosen !== (lodging?.booking_id ?? "") ? { bookingId: chosen || null } : {}) : deadLink ? { bookingId: null } : {};
  const searching = mode !== "nights" && picked === null;
  const index = (id: string) => days.findIndex((d) => d.id === id);
  const range = days.slice(index(first), index(last) + 1);
  const owner = (d: Day) => (d.lodging_id && d.lodging_id !== lodging?.id ? lodgings.find((l) => l.id === d.lodging_id) : undefined);
  const taken = range.flatMap((d) => {
    const l = owner(d);
    return l ? [{ day: d, place: l.place.name }] : [];
  });

  function save() {
    const dayIds = range.map((d) => d.id);
    if (mode === "add" && picked) onAdd(picked, dayIds, bookingId || null);
    else if (lodging) onUpdate(lodging.id, { dayIds, ...bookingChange });
    onClose();
  }

  function pick(place: AccommodationResult) {
    if (mode === "place" && lodging) {
      onUpdate(lodging.id, { place });
      onClose();
    } else setPicked(place);
  }

  return createPortal(
    <>
      <Sheet label={mode === "nights" ? t("lodging.nightsTitle") : t("lodging.title")} onClose={onClose}>
        <h2 className="sheet__title">{mode === "nights" ? t("lodging.nightsTitle") : t("lodging.title")}</h2>
        {searching ? (
          <Search near={near} bbox={bbox} onPick={pick} />
        ) : (
          <div className="lodging-picker__nights">
            {picked && <p className="lodging-picker__chosen">{picked.name}</p>}
            {!picked && lodging && <p className="lodging-picker__chosen">{lodging.place.name}</p>}
            <div className="stay__add">
              <label className="lodging-picker__field">
                <span className="add-stop__label">{t("lodging.first")}</span>
                <select
                  className="add-stop__input"
                  value={first}
                  onChange={(e) => {
                    setFirst(e.target.value);
                    if (index(e.target.value) > index(last)) setLast(e.target.value);
                  }}
                >
                  {days.map((d) => (
                    <option key={d.id} value={d.id}>
                      {nightLabel(d)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="lodging-picker__field">
                <span className="add-stop__label">{t("lodging.last")}</span>
                <select className="add-stop__input" value={last} onChange={(e) => setLast(e.target.value)}>
                  {days.map((d, i) =>
                    i >= index(first) ? (
                      <option key={d.id} value={d.id}>
                        {nightLabel(d)}
                      </option>
                    ) : null,
                  )}
                </select>
              </label>
            </div>
            {lodgingBookings.length > 0 && (
              <label className="lodging-picker__field">
                <span className="add-stop__label">{t("lodging.booking")}</span>
                <select className="add-stop__input" value={bookingId} onChange={(e) => setChosen(e.target.value)}>
                  <option value="">{t("lodging.noBooking")}</option>
                  {lodgingBookings.map((b) => (
                    <option key={b.id} value={b.id}>
                      {bookingLabel(b)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {taken.map(({ day, place }) => (
              <p key={day.id} className="day-sheet__hint lodging-picker__conflict">
                {t("lodging.sleepsAt", { n: index(day.id) + 1, place })}
              </p>
            ))}
            <div className="sheet__actions">
              <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
                {t("stay.cancel")}
              </button>
              <button type="button" className="sheet__button" onClick={() => (taken.length > 0 ? setAsking(true) : save())}>
                {t("lodging.save")}
              </button>
            </div>
          </div>
        )}
      </Sheet>
      {asking && (
        <ConfirmDialog
          title={t("lodging.moveTitle")}
          message={t("lodging.moveMessage", { places: [...new Set(taken.map((x) => x.place))].join(", ") })}
          confirmLabel={t("lodging.moveConfirm")}
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            save();
          }}
        />
      )}
    </>,
    document.body,
  );
}

/** Provider (or the type) and the check-in date. */
function bookingLabel(b: Booking): string {
  const name = b.provider ?? b.type;
  return b.starts_at ? `${name}, ${weekdayDate(new Date(b.starts_at))}` : name;
}

function Search({ near, bbox, onPick }: { near: [number, number] | null; bbox: Bbox | null; onPick: (p: AccommodationResult) => void }) {
  const { t } = useTranslation("day");
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const id = useId();
  const online = useOnlineStatus();

  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);

  const enabled = online && near !== null && q.length >= 2;
  const results = useAccommodationSearch(q, near, bbox, enabled);
  const input = useRef<HTMLInputElement>(null);
  const message = !enabled ? "" : results.searchingWider ? t("add.searchingWider") : results.widened ? t(results.wasEmptyInArea ? "add.nothingInArea" : "add.includingWider") : "";
  const widen = () => {
    // The button goes away: focus moves to the field rather than to the page.
    input.current?.focus({ preventScroll: true });
    results.searchWider();
  };
  const failure = (error: unknown) => {
    if (!(error instanceof ApiError)) return anyErrorText(error);
    if (error.status === 503) return t("lodging.notSetUp");
    if (error.status === 429) return t("add.rate");
    return t("lodging.failed");
  };

  return (
    <div className="add-stop">
      <label htmlFor={id} className="add-stop__label">
        {t("lodging.searchLabel")}
      </label>
      <input
        id={id}
        ref={input}
        type="search"
        className="add-stop__input"
        placeholder={t("lodging.placeholder")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        autoComplete="off"
        disabled={!online || near === null}
      />
      {!online && <p className="day-sheet__hint">{t("lodging.needsConnection")}</p>}
      {online && near === null && <p className="day-sheet__hint">{t("lodging.needsAnchor")}</p>}
      {enabled && (
        <AsyncListState
          loading={results.isLoading}
          error={results.error ? failure(results.error) : null}
          onRetry={results.retry}
        />
      )}
      <p role="status" className={message ? "day-sheet__hint" : "visually-hidden"}>{message}</p>
      {enabled && results.none && <p className="day-sheet__hint">{t("lodging.none")}</p>}
      <div className="add-stop__results">
        {enabled &&
          results.results?.map((p) => (
            <button key={p.id} type="button" className="add-stop__result" onClick={() => onPick(p)}>
              <span className="stop-row__text">
                <span className="stop-row__name">{p.name}</span>
                <span className="stop-row__meta">
                  {[KINDS.includes(p.kind) ? t(`lodging.kind.${p.kind}`) : t("lodging.kind.other"), p.address].filter(Boolean).join(" · ")}
                </span>
              </span>
            </button>
          ))}
        {enabled && results.offerWider && (
          <button type="button" className="day-sheet__text-button" onClick={widen}>
            {t("add.searchWider")}
          </button>
        )}
      </div>
    </div>
  );
}
