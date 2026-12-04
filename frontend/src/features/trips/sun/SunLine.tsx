import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useFormatters } from "../../../shared/i18n";
import type { Day, Stay, Trip } from "../api";
import { daySun } from "./daySun";
import "./sun-line.css";

interface Props {
  trip: Pick<Trip, "start_date" | "destination"> | undefined;
  day: Pick<Day, "position" | "stay_id" | "stops"> | null | undefined;
  stays: Pick<Stay, "id" | "place">[] | undefined;
}

/**
 * Quiet secondary line with a day's sunrise and sunset in the place's zone, or a polar-day/night note.
 * Computed from the local store only; renders nothing without a trip start date or a place.
 */
export function SunLine({ trip, day, stays }: Props) {
  const { t } = useTranslation("day");
  const { formatTime } = useFormatters();
  const sun = useMemo(() => (trip && day ? daySun(trip, day, stays ?? []) : null), [trip, day, stays]);
  if (!sun) return null;
  const { sunrise, sunset, polar } = sun.sun;
  let text: string;
  if (polar) text = t(polar === "day" ? "sun.polarDay" : "sun.polarNight");
  else if (sunrise !== null && sunset !== null) {
    text = t("sun.line", { rise: formatTime(sunrise, sun.zone), set: formatTime(sunset, sun.zone) });
  } else return null;
  return <p className="sun-line">{text}</p>;
}
