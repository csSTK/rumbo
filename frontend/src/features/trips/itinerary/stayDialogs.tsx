import { useQuery } from "@tanstack/react-query";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useDialogFocus } from "../../../shared/ui/useDialogFocus";
import { type PlaceResult, placeSearchQuery, type Stay } from "../api";
import { isValidStayNights, MAX_STAY_NIGHTS } from "../local";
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
