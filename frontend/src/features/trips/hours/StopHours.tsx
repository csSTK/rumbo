import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { dayHours, weekHours, type DayHours } from "../../../shared/hours/openingHours";
import { useFormatters } from "../../../shared/i18n";
import { holidayNames, holidaysQuery } from "../../holidays/api";
import { closedByHoliday, deviceToday, intervalsText, mondayOf, weekdayIndex } from "./format";
import "./hours.css";

const WEEKDAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

interface Props {
  tripId: string;
  /** The place name, so the toggle has a name of its own among many rows. */
  name?: string;
  /** The place's OSM opening_hours rule; null or empty when unknown. */
  rule: string | null | undefined;
  /** The stop's date (YYYY-MM-DD); today on this device when the trip has no dates. */
  date: string | null;
}

/**
 * One line with the place's opening hours on the stop's date. With a rule it is a disclosure that
 * opens the week; a rule the evaluator cannot read shows its raw text there. Holidays come from the
 * trip's stored holidays (the device copy offline), so a PH rule works without a connection.
 */
export function StopHours({ tripId, name, rule, date }: Props) {
  const { t, i18n } = useTranslation("hours");
  const formatters = useFormatters();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const range = (from: string, to: string) => t("range", { from, to });
  const text = rule?.trim() ? rule.trim() : null;
  const day = date ?? deviceToday();
  const holidays = useQuery({ ...holidaysQuery(tripId), enabled: text !== null }).data?.rows;

  const holidayRows = useMemo(() => holidays ?? [], [holidays]);
  const holidayDates = useMemo(() => holidayRows.map((r) => r.date), [holidayRows]);
  const holiday = holidayRows.find((r) => r.date === day);
  const today: DayHours | null = text ? dayHours(text, day, holiday !== undefined) : null;

  if (!text || !today) {
    return <p className="stop-hours stop-hours__line">{t("unknown")}</p>;
  }

  let summary: string;
  if (today.kind === "open") summary = t("open", { hours: intervalsText(today, formatters, range) });
  else if (today.kind === "always") summary = t("open24");
  else if (today.kind === "closed") {
    const names = holiday && closedByHoliday(text, day, true) ? holidayNames(holiday.holidays[0], holiday.country, i18n.language) : [];
    summary = names.length > 0 ? t("closedOnHoliday", { name: names.join(", ") }) : t(`closedOn.${WEEKDAY_KEYS[weekdayIndex(day)]}`);
  } else summary = t("unknown");

  const week = open && today.kind !== "unknown" ? weekHours(text, mondayOf(day), holidayDates) : null;
  const monday = mondayOf(day);

  return (
    <div className="stop-hours">
      <button
        type="button"
        className="stop-hours__toggle stop-hours__line"
        aria-label={name ? t("toggle", { name, summary }) : undefined}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{summary}</span>
        <span className="stop-hours__chevron" aria-hidden="true">
          <ChevronDown size={16} strokeWidth={2} />
        </span>
      </button>
      <div id={panelId} hidden={!open}>
        {open && (
          <>
            {week ? (
              <ul className="stop-hours__week" aria-label={t("week")}>
                {week.map((h, i) => {
                  const d = new Date(`${monday}T00:00:00Z`);
                  d.setUTCDate(d.getUTCDate() + i);
                  const iso = d.toISOString().slice(0, 10);
                  return (
                    <li key={iso} className="stop-hours__day" aria-current={iso === day ? "date" : undefined}>
                      <span>{formatters.formatWeekdayLong(iso)}</span>
                      <span className="stop-hours__times">
                        {h.kind === "closed" ? t("closed") : h.kind === "always" ? t("allDay") : h.kind === "open" ? intervalsText(h, formatters, range) : t("unknownShort")}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="stop-hours__raw">
                <span className="stop-hours__raw-label">{t("rawRule")}</span> <code>{text}</code>
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
