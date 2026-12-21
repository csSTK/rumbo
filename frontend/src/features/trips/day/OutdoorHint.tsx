import { useTranslation } from "react-i18next";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useDayWeather } from "../../weather/api";
import { isInRainWindow, isRainyForecast } from "../../weather/rainyDay";
import { calendarDate } from "../../../shared/dates/calendar";
import type { Stop } from "../api";
import { isOutdoorStop } from "./outdoorStop";
import "./outdoor-hint.css";

interface Props {
  tripId: string;
  dayId: string;
  /** The day's own date (YYYY-MM-DD); none without a trip start date. */
  dayDate: string | null;
  stop: Pick<Stop, "place_id" | "kind"> & { place: { timezone?: string | null } };
  /** Today's date (YYYY-MM-DD); default: now in the stop's place zone. */
  today?: string;
}

/**
 * A small 'Outdoor' label on an outdoor stop (park, viewpoint, beach...) of a rainy day today or tomorrow.
 * Reads the forecast and the place category from the device; renders nothing otherwise and never writes.
 */
export function OutdoorHint({ tripId, dayId, dayDate, stop, today }: Props) {
  const { t } = useTranslation("day");
  const weather = useDayWeather(tripId, dayId);
  const category = useLive(async () => ((await db.places.get(stop.place_id))?.category as string | null | undefined) ?? null, [stop.place_id]);
  const rainy = dayDate !== null && isRainyForecast(weather) && isInRainWindow(dayDate, today ?? calendarDate(new Date(), stop.place.timezone));
  if (!rainy || !isOutdoorStop({ category: category ?? null, kind: stop.kind })) return null;
  return (
    <span className="outdoor-hint" role="img" aria-label={t("stop.outdoorLabel")}>
      {t("stop.outdoor")}
    </span>
  );
}
