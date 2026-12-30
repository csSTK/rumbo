import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { HOURS_CODES } from "./confirmed";
import "./hours.css";

interface Props {
  /** The stop just confirmed from a warning; null while there is nothing to say. */
  name: string | null;
  /** The stop whose confirmation was just taken back with this line's Undo. */
  undone: { stopId: string; name: string } | null;
  onUndo: () => void;
}

/** The stop's returned opening-hours warning beside `region`: its chip, else the folded group holding it. */
function warningOf(region: HTMLElement, stopId: string): HTMLElement | undefined {
  return [...(region.parentElement?.querySelectorAll<HTMLElement>("[data-stops]") ?? [])].find(
    (el) => HOURS_CODES.has(el.dataset.code as never) && el.dataset.stops!.split(" ").includes(stopId),
  );
}

/**
 * "Museum: Confirmed as open · Undo" where the confirmed warning was. The status region stays
 * mounted (empty) so the line and the undo are announced. After Undo the focus goes to the returned
 * warning; when that is not there, the "undone" line shows and takes it.
 */
export function HoursConfirmNotice({ name, undone, onUndo }: Props) {
  const { t } = useTranslation("hours");
  const region = useRef<HTMLDivElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  const [alone, setAlone] = useState<object | null>(null);
  const shown = name !== null;
  // The warning and its focused button are gone: move on to Undo.
  useEffect(() => {
    if (shown) undo.current?.focus();
  }, [shown, name]);
  useEffect(() => {
    if (!undone || !region.current) return;
    const warning = warningOf(region.current, undone.stopId);
    if (warning) return warning.focus();
    setAlone(undone);
    region.current.focus();
  }, [undone]);
  const quiet = !shown && undone !== null && alone !== undone;
  return (
    <div ref={region} role="status" tabIndex={-1} className={quiet ? "hours-notice hours-notice--quiet" : "hours-notice"}>
      {shown ? (
        <p className="open-confirmation">
          <span>{t("confirmedNamed", { name })}</span>
          <button ref={undo} type="button" className="open-confirmation__button" aria-label={t("undoConfirm", { name })} onClick={onUndo}>
            {t("undo")}
          </button>
        </p>
      ) : (
        undone && <p className={quiet ? "visually-hidden" : "open-confirmation"}>{t("undone", { name: undone.name })}</p>
      )}
    </div>
  );
}
