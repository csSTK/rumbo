import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useDialogFocus } from "../../../shared/ui/useDialogFocus";
import { type Day, formatDateRange, type PlaceResult, placeSearchQuery, type Stay } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { ChevronDownIcon, ChevronUpIcon, MinusIcon, PlusIcon, TrashIcon } from "./icons";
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
  onSelectDay: (dayId: string) => void;
}

/** ISO date `index` days after `start`, without time zone shifts. */
function dateAt(start: string, index: number): string {
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + index);
  return d.toISOString().slice(0, 10);
}

function nightsLabel(n: number): string {
  return `${n} ${n === 1 ? "night" : "nights"}`;
}

/** "Dec 1 – Dec 3, 2026" with trip dates, else "Day 1–3". */
function rangeLabel(stay: Stay, days: Day[], startDate: string | null): string | null {
  const numbers = stay.days.map((d) => days.findIndex((x) => x.id === d.id)).filter((i) => i >= 0);
  if (numbers.length === 0) return null;
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  if (startDate) return formatDateRange(dateAt(startDate, first), dateAt(startDate, last));
  return first === last ? `Day ${first + 1}` : `Day ${first + 1}–${last + 1}`;
}

/** Days grouped under their stay (place, nights, dates), with controls for editors. */
export function StayList({ stays, days, startDate, canEdit, edits, near, onSelectDay }: Props) {
  const [lowering, setLowering] = useState<Stay | null>(null);
  const [deleting, setDeleting] = useState<Stay | null>(null);
  const shown = new Set(stays.flatMap((s) => s.days.map((d) => d.id)));
  // With stays, days of no stay (or of a stay whose place is not on this device) stay reachable here.
  const loose = stays.length > 0 ? days.filter((d) => !shown.has(d.id)) : [];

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
      Day {days.findIndex((x) => x.id === d.id) + 1}
    </button>
  );

  return (
    <div className="stay-list">
      {stays.map((stay, i) => {
        const range = rangeLabel(stay, days, startDate);
        return (
          <section key={stay.id} className="stay" role="group" aria-label={`Stay ${stay.place.name}`}>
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
                    aria-label={`Fewer nights in ${stay.place.name}`}
                    disabled={stay.nights <= 1}
                    onClick={() => lower(stay)}
                  >
                    <MinusIcon />
                  </button>
                  <button
                    type="button"
                    className="stay__icon"
                    aria-label={`More nights in ${stay.place.name}`}
                    onClick={() => void edits.setNights(stay.id, stay.nights + 1)}
                  >
                    <PlusIcon />
                  </button>
                  <button
                    type="button"
                    className="stay__icon"
                    aria-label={`Move ${stay.place.name} up`}
                    disabled={i === 0}
                    onClick={() => void edits.moveStay(stay.id, i - 1)}
                  >
                    <ChevronUpIcon />
                  </button>
                  <button
                    type="button"
                    className="stay__icon"
                    aria-label={`Move ${stay.place.name} down`}
                    disabled={i === stays.length - 1}
                    onClick={() => void edits.moveStay(stay.id, i + 1)}
                  >
                    <ChevronDownIcon />
                  </button>
                  <button
                    type="button"
                    className="stay__icon stay__icon--danger"
                    aria-label={`Delete stay ${stay.place.name}`}
                    onClick={() => setDeleting(stay)}
                  >
                    <TrashIcon />
                  </button>
                </div>
              )}
            </div>
            <div className="stay__days">{stay.days.map((d) => dayButton(d, `Day ${days.findIndex((x) => x.id === d.id) + 1} in ${stay.place.name}`))}</div>
          </section>
        );
      })}

      {loose.length > 0 && (
        <section className="stay" role="group" aria-label="Other days">
          <h3 className="stay__name">Other days</h3>
          <div className="stay__days">
            {loose.map((d) => dayButton(d, `Day ${days.findIndex((x) => x.id === d.id) + 1}, no stay`))}
          </div>
        </section>
      )}

      {canEdit && <AddStay near={near} onAdd={(place, nights) => void edits.addStay(place, nights)} />}

      {lowering && (
        <ConfirmDialog
          title={`Fewer nights in ${lowering.place.name}?`}
          message={(() => {
            const n = lowering.days[lowering.days.length - 1]?.stops.length ?? 0;
            return `${n} stop${n === 1 ? "" : "s"} will be removed with the last day.`;
          })()}
          confirmLabel="Remove night"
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
          {`Delete stay ${stay.place.name}?`}
        </h2>
        <p id="stay-delete-message" className="sheet__text">
          {stay.days.length === 0
            ? "This stay has no days."
            : `Keep its ${stay.days.length} day${stay.days.length === 1 ? "" : "s"}, or delete them with their ${stops} stop${stops === 1 ? "" : "s"}.`}
        </p>
        <div className="sheet__actions stay__dialog-actions">
          <button ref={cancelRef} type="button" className="sheet__button sheet__button--quiet" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="sheet__button sheet__button--quiet" onClick={() => onDelete(false)}>
            Keep days
          </button>
          {stay.days.length > 0 && (
            <button type="button" className="sheet__button sheet__button--danger" onClick={() => onDelete(true)}>
              Delete days too
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Place search plus a nights count: picking a result appends the stay with that many days. */
function AddStay({ near, onAdd }: { near: [number, number] | null; onAdd: (place: PlaceResult, nights: number) => void }) {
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
  const results = useQuery({ ...placeSearchQuery(q, near), enabled });
  const count = Number(nights);
  const valid = Number.isInteger(count) && count >= 1;

  return (
    <div className="add-stop">
      <label htmlFor={id} className="add-stop__label">
        Add a stay
      </label>
      <div className="stay__add">
        <input
          id={id}
          type="search"
          className="add-stop__input"
          aria-label="Search a place to stay"
          placeholder="Search a place"
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoComplete="off"
          disabled={!online}
        />
        <input
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          className="add-stop__input stay__nights"
          aria-label="Nights"
          value={nights}
          onChange={(e) => setNights(e.target.value)}
        />
      </div>
      {!online && <p className="day-sheet__hint">Place search needs a connection.</p>}
      {enabled && !valid && <p className="day-sheet__hint">A stay needs at least one night.</p>}
      {enabled && results.isError && (
        <p role="alert" className="day-sheet__notice">
          {results.error instanceof ApiError && results.error.status === 503
            ? "Place search is not set up."
            : "Place search failed."}
        </p>
      )}
      {enabled && results.data?.length === 0 && <p className="day-sheet__hint">No places found.</p>}
      <div className="add-stop__results">
        {enabled &&
          results.data?.map((p) => (
            <button
              key={p.id}
              type="button"
              className="add-stop__result"
              aria-label={`Add ${p.name} as a stay`}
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
