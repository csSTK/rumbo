import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { isConfirmedOpen } from "./confirmed";
import "./hours.css";

interface Props {
  stop: { hours_confirmed_for?: string | null; place: { name: string; opening_hours?: string | null } };
  /** The stop's date (YYYY-MM-DD); null without trip dates, where nothing can be confirmed. */
  date: string | null;
  canEdit: boolean;
  onChange: (confirmedFor: string | null) => void;
}

/** Under the stop's opening hours: confirm that it is open anyway, or see and undo that. */
export function OpenConfirmation({ stop, date, canEdit, onChange }: Props) {
  const { t } = useTranslation("hours");
  const confirmed = isConfirmedOpen(stop, date);
  const button = useRef<HTMLButtonElement>(null);
  // Set by a tap here only: a confirmation that arrives by sync must not move the focus.
  const acted = useRef(false);
  useEffect(() => {
    if (!acted.current) return;
    acted.current = false;
    button.current?.focus();
  }, [confirmed]);

  if (!confirmed && (!canEdit || date === null || !stop.place.opening_hours?.trim())) return null;
  const change = (value: string | null) => {
    acted.current = true;
    onChange(value);
  };
  return (
    <div className="open-confirmation">
      {/* Mounted before the change, so screen readers announce the note. */}
      <span role="status">{confirmed ? t("confirmedShared") : null}</span>
      {canEdit &&
        (confirmed ? (
          <button key="undo" ref={button} type="button" className="open-confirmation__button" aria-label={t("undoConfirm", { name: stop.place.name })} onClick={() => change(null)}>
            {t("undo")}
          </button>
        ) : (
          <button key="confirm" ref={button} type="button" className="open-confirmation__button" onClick={() => change(date)}>
            {t("confirm")}
          </button>
        ))}
    </div>
  );
}
