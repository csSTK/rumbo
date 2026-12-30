import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useFormatters } from "../../../shared/i18n";
import { holidaysQuery } from "../../holidays/api";
import { opensLater } from "./opensLater";
import "./hours.css";

interface Props {
  tripId: string;
  /** The open day's stops in order. */
  stops: { planned_arrival: string | null; hours_confirmed_for?: string | null; place: { name: string; opening_hours?: string | null } }[];
  /** The day's date (YYYY-MM-DD); null for a trip without dates, which gets no hint. */
  date: string | null;
}

/**
 * Day view only: a quiet info note when the first timed stop arrives before its place opens
 * ("Opens at 10:00"). Computed on the device from the place's hours and the stored holidays; never
 * sent anywhere and not shown in Today.
 */
export function OpensLaterHint({ tripId, stops, date }: Props) {
  const { t } = useTranslation("hours");
  const { formatClock } = useFormatters();
  const needed = date !== null && stops.some((s) => s.planned_arrival && s.place.opening_hours?.trim());
  const rows = useQuery({ ...holidaysQuery(tripId), enabled: needed }).data?.rows;
  if (!needed || date === null) return null;
  const hint = opensLater(stops, date, rows?.some((r) => r.date === date) ?? false);
  if (!hint) return null;
  return (
    <p className="opens-later" role="note">
      <span className="opens-later__name">{hint.name}</span>
      <span>{t("opensLater", { time: formatClock(hint.time) })}</span>
    </p>
  );
}
