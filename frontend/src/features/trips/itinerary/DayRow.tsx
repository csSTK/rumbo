import { useEffect, useId, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useFormatters } from "../../../shared/i18n";
import type { Day } from "../api";
import { dayName } from "../day/dayName";
import { useIssueText } from "../day/issueText";
import { WarningIcon } from "../day/icons";
import { dayOfMonth, type DayMeta } from "./dayMeta";

interface Props {
  day: Day;
  /** The day's number in the trip (1-based). */
  number: number;
  /** ISO date of the day, or null without trip dates. */
  date: string | null;
  meta: DayMeta;
  /** A day outside any stay says so in its name. */
  noStay?: boolean;
  open: boolean;
  /** The day was just created and opened by the user: scroll to it even though the row mounts open. Fires once. */
  scrollRequest?: boolean;
  /** Called after a requested scroll, so the request is not repeated by a later remount. */
  onScrolled?: () => void;
  onToggle: () => void;
  /** The opened day's content, rendered under the row. */
  children?: ReactNode;
}

/** One day as a compact row: date tile, title, one meta line and an Ideas chip when empty. Tap opens or closes it. */
export function DayRow({ day, number, date, meta, noStay, open, scrollRequest, onScrolled, onToggle, children }: Props) {
  const { t } = useTranslation("day");
  const { formatWeekday } = useFormatters();
  const issueText = useIssueText();
  const metaId = useId();
  const title = day.title?.trim() || null;
  const ideasId = useId();
  const row = useRef<HTMLLIElement>(null);
  const tile = date ? { weekday: formatWeekday(date), day: dayOfMonth(date) } : null;
  const warning = meta.warning;

  // A row that goes from closed to open scrolls to the top of the sheet, and so does a just-created day (its
  // row mounts open). A row that mounts open for any other reason (the list regrouped after stays or transport
  // loaded) stays where it is.
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open && (!wasOpen.current || scrollRequest)) {
      if (typeof row.current?.scrollIntoView === "function") row.current.scrollIntoView({ block: "start" });
      if (scrollRequest) onScrolled?.();
    }
    wasOpen.current = open;
    // Only a change of `open` or a new request scrolls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scrollRequest]);

  const label = title ? t("itinerary.rowTitled", { n: number, title }) : t("sheet.day", { n: number });
  const parts = [t("itinerary.stops", { count: meta.stops }), meta.arrival ? t("itinerary.arrives", { time: meta.arrival }) : null];

  return (
    <li ref={row} className="day-row" data-open={open || undefined}>
      <button
        type="button"
        className="day-row__main"
        aria-expanded={open}
        aria-label={noStay ? t(title ? "stay.dayNoStayTitled" : "stay.dayNoStay", { n: number, title }) : label}
        aria-describedby={meta.ideas ? `${metaId} ${ideasId}` : metaId}
        onClick={onToggle}
      >
        <span className="day-row__tile" aria-hidden="true">
          {tile ? (
            <>
              <span className="day-row__weekday">{tile.weekday}</span>
              <span className="day-row__date">{tile.day}</span>
            </>
          ) : (
            <span className="day-row__date">{number}</span>
          )}
        </span>
        <span className="day-row__text">
          <span className="day-row__title">{dayName(t, day.title, number)}</span>
          <span id={metaId} className={warning ? "day-row__meta day-row__meta--warning" : "day-row__meta"}>
            {warning ? (
              <>
                <WarningIcon />
                {issueText(warning)}
              </>
            ) : meta.stops > 0 ? (
              parts.filter(Boolean).join(" · ")
            ) : null}
          </span>
        </span>
        {meta.ideas && <span id={ideasId} className="day-row__chip">{t("itinerary.ideas")}</span>}
      </button>
      {open && children}
    </li>
  );
}
