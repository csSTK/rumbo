import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { dayName } from "./dayName";
import { PencilIcon } from "./icons";

interface Props {
  /** The day's number in the trip (1-based); the heading when the day has no title. */
  number: number;
  title: string | null;
  /** Editors and owners get a rename control; viewers read only. */
  canEdit: boolean;
  /** Called with the trimmed title, or null when it was cleared. Not called when nothing changed. */
  onRename: (title: string | null) => void;
  /** Moves focus to the heading (e.g. after the assistant opened this day); `onFocused` follows once it has it. */
  focus?: boolean;
  onFocused?: () => void;
}

/** Server limit of a day title. */
const MAX_LENGTH = 200;

/** A day's heading: its title (else "Day N"); tap the pencil to rename inline (Enter or blur saves, Escape cancels). */
export function DayTitle({ number, title, canEdit, onRename, focus, onFocused }: Props) {
  const { t } = useTranslation("day");
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = dayName(t, title, number);

  useEffect(() => {
    if (draft !== null) input.current?.select();
    // Select once when editing starts, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft === null]);

  useEffect(() => {
    if (!focus || !heading.current) return;
    heading.current.focus({ preventScroll: true });
    onFocused?.();
    // Once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  function start() {
    done.current = false;
    setDraft(title ?? "");
  }

  function finish(save: boolean) {
    if (done.current || draft === null) return;
    done.current = true;
    const next = draft.trim() || null;
    setDraft(null);
    if (save && next !== (title?.trim() || null)) onRename(next);
  }

  if (draft !== null) {
    return (
      <div className="day-title">
        <input
          ref={input}
          className="day-title__input"
          aria-label={t("sheet.titleLabel")}
          placeholder={t("sheet.titlePlaceholder")}
          maxLength={MAX_LENGTH}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => finish(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter") finish(true);
            else if (e.key === "Escape") finish(false);
          }}
        />
      </div>
    );
  }

  return (
    <div className="day-title">
      <h2 ref={heading} tabIndex={-1} className="day-title__text">
        {shown}
      </h2>
      {canEdit && (
        <button type="button" className="day-title__edit" aria-label={t("sheet.renameDay", { n: number })} onClick={start}>
          <PencilIcon />
        </button>
      )}
    </div>
  );
}
