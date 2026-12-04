import { useTranslation } from "react-i18next";
import { type DayHolidays, holidayNames, useDayHolidayRow } from "./api";
import "./holidays.css";

/** The chips themselves: one per holiday, local name first, a second name when it adds something. */
export function HolidayChips({ entry }: { entry: DayHolidays }) {
  const { t, i18n } = useTranslation("holidays");
  const chips = entry.holidays
    .map((h) => holidayNames(h, entry.country, i18n.language))
    .filter((names) => names.length > 0);
  if (chips.length === 0) return null;
  return (
    <span className="holiday-badges">
      {chips.map(([first, second]) => (
        <span
          key={`${first}|${second ?? ""}`}
          className="holiday-badge"
          role="group"
          aria-label={t("label", { name: second ? `${first}, ${second}` : first })}
        >
          {first}
          {second && <span className="holiday-badge__second">{second}</span>}
        </span>
      ))}
    </span>
  );
}

/** Public holiday badge for one day; renders nothing for days without holidays. */
export function HolidayBadge({ tripId, dayId }: { tripId: string; dayId: string | null }) {
  const entry = useDayHolidayRow(tripId, dayId);
  return entry ? <HolidayChips entry={entry} /> : null;
}
