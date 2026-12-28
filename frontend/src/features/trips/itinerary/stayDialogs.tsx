import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useFormatters } from "../../../shared/i18n";
import { ApiError } from "../../../shared/api/apiFetch";
import { db } from "../../../shared/offline/db";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useDialogFocus } from "../../../shared/ui/useDialogFocus";
import { type PlaceResult, placeSearchQuery, type Stay } from "../api";
import { isValidStayNights, MAX_STAY_NIGHTS, readStays } from "../local";
import { type DayContent, describeLoss, isEmptyDay, localSignature, readDayContent, UNKNOWN_CONTENT, useDayContent } from "../day/dayContent";
import { PlusIcon } from "../day/icons";
import "../create-trip-sheet.css";

/** Asks what happens to the days of a deleted stay; Cancel has focus so Enter never deletes. */
export function DeleteStayDialog({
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
  const formatters = useFormatters();
  const content = useDayContent(stay.trip_id, stay.days.map((d) => d.id));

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
        <p id="stay-delete-message" className="sheet__text" aria-live="polite" aria-atomic="true">
          {stay.days.length === 0
            ? t("stay.deleteNoDays")
            : t("stay.deleteMessage", { count: stay.days.length })}
          {stay.days.length > 0 && content && !isEmptyDay(content) &&
            ` ${describeLoss(t, formatters.formatList, content, stay.days.length, "lost.alsoDays")}`}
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

/** Asks what happens to a stay's last day when its nights are lowered; Cancel has focus so Enter never deletes. */
function FewerNightsDialog({
  place,
  content,
  onCancel,
  onFewer,
}: {
  place: string;
  content: DayContent;
  onCancel: () => void;
  onFewer: (keepDay: boolean) => void;
}) {
  const { t } = useTranslation("day");
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, { onClose: onCancel, initialFocus: cancelRef });
  const formatters = useFormatters();

  return createPortal(
    <div className="sheet-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        className="sheet"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-title" className="sheet__title">
          {t("stay.fewerTitle", { place })}
        </h2>
        {/* Live: the text can change while the dialog is open (the data moved on). */}
        <p id="confirm-message" className="sheet__text" aria-live="polite" aria-atomic="true">
          {`${t("stay.fewerMessage")} ${describeLoss(t, formatters.formatList, content, 1, "lost.alsoDays")}`}
        </p>
        <div className="sheet__actions stay__dialog-actions">
          <button ref={cancelRef} type="button" className="sheet__button sheet__button--quiet" onClick={onCancel}>
            {t("stay.cancel")}
          </button>
          <button type="button" className="sheet__button sheet__button--quiet" onClick={() => onFewer(true)}>
            {t("stay.keepDay")}
          </button>
          <button type="button" className="sheet__button sheet__button--danger" onClick={() => onFewer(false)}>
            {t("stay.removeNight")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A last day as it was looked at: what the confirm describes, and what has to be unchanged to remove it. */
interface Check {
  stay: Stay;
  dayId: string;
  /** The day's local rows (null: they could not be read). */
  signature: string | null;
  content: DayContent;
}

const lastDayId = (stay: Stay) => stay.days[stay.days.length - 1]?.id;

/** The stay as it is now (undefined: it is gone); the given one when it cannot be read. */
async function currentStay(tripId: string, stay: Stay): Promise<Stay | undefined> {
  try {
    return (await readStays(db, tripId)).find((s) => s.id === stay.id);
  } catch (error) {
    console.error("The stay could not be read", { tripId }, error);
    return stay;
  }
}

async function signatureOf(tripId: string, dayId: string): Promise<string | null> {
  try {
    return await localSignature(db, tripId, dayId);
  } catch (error) {
    console.error("The day's content could not be read", { tripId }, error);
    return null;
  }
}

/** Still the last day of the stay, with the same local rows. */
const unchanged = async (tripId: string, now: Stay, check: Check) =>
  lastDayId(now) === check.dayId && (await signatureOf(tripId, check.dayId)) === check.signature;

/**
 * The nights minus button of the stay list and Quick setup. It takes exactly the last day it looked at from
 * the stay: removed at once when that day is really empty, else after `dialog` has named what goes with it and
 * offered to keep the day without a stay. A stay or day that changed meanwhile is asked about again. `pending`
 * holds the stays being looked at.
 */
export function useFewerNights(tripId: string, lower: (stay: Stay, keepDay: boolean) => unknown) {
  const client = useQueryClient();
  // Stays can be checked side by side; their questions are asked one after the other.
  const [queue, setQueue] = useState<Check[]>([]);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const busy = useRef(new Set<string>());
  const confirming = useRef(false);

  async function look(stay: Stay): Promise<Check> {
    const dayId = lastDayId(stay)!;
    const signature = await signatureOf(tripId, dayId);
    let content = UNKNOWN_CONTENT;
    try {
      content = await readDayContent(db, client, tripId, [dayId]);
    } catch (error) {
      console.error("The day's content could not be read", { tripId }, error);
    }
    return { stay, dayId, signature, content };
  }

  // The writer takes a night count: counted from the current days, so only the last one goes.
  const remove = async (stay: Stay, keepDay = false) => {
    if (stay.days.length > 1) await lower({ ...stay, nights: stay.days.length }, keepDay);
  };

  async function request(stay: Stay) {
    if (!lastDayId(stay)) return void lower(stay, false);
    if (busy.current.has(stay.id)) return;
    busy.current.add(stay.id);
    setPending(new Set(busy.current));
    try {
      const check = await look(stay);
      const now = await currentStay(tripId, stay);
      if (!now || !lastDayId(now)) return;
      if (!(await unchanged(tripId, now, check))) {
        // Something moved while we looked: never remove without asking.
        const again = await look(now);
        setQueue((q) => [...q, again]);
      } else if (isEmptyDay(check.content)) await remove(now);
      else setQueue((q) => [...q, { ...check, stay: now }]);
    } finally {
      busy.current.delete(stay.id);
      setPending(new Set(busy.current));
    }
  }

  async function confirm(asked: Check, keepDay: boolean) {
    if (confirming.current) return;
    confirming.current = true;
    try {
      const now = await currentStay(tripId, asked.stay);
      // Cancel while this reads has already dropped the question; the replacement below then does nothing.
      if (now && lastDayId(now) && !(await unchanged(tripId, now, asked))) {
        const again = await look(now);
        setQueue((q) => (q[0] === asked ? [again, ...q.slice(1)] : q));
        return;
      }
      setQueue((q) => q.slice(1));
      if (now) await remove(now, keepDay);
    } finally {
      confirming.current = false;
    }
  }

  const asked = queue[0];
  const dialog = asked && (
    <FewerNightsDialog
      key={asked.stay.id}
      place={asked.stay.place.name}
      content={asked.content}
      onCancel={() => setQueue((q) => q.slice(1))}
      onFewer={(keepDay) => void confirm(asked, keepDay)}
    />
  );
  return { request: (stay: Stay) => void request(stay), pending, dialog };
}

/** Place search plus a nights count: picking a result appends the stay with that many days. */
export function AddStay({
  near,
  onAdd,
  inputRef,
}: {
  near: [number, number] | null;
  onAdd: (place: PlaceResult, nights: number) => void;
  /** Gives the caller the search input (to focus it); when set, the input keeps focus after a place is added. */
  inputRef?: RefObject<HTMLInputElement | null>;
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
  const results = useQuery({ ...placeSearchQuery(q, near, null, "settlement"), enabled });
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
          ref={inputRef}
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
      <p className="day-sheet__hint">{t("stay.cityHint")}</p>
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
                inputRef?.current?.focus();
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
