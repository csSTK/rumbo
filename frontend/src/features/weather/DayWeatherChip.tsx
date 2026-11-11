import { useTranslation } from "react-i18next";
import { type DayWeather, formatAsOf, hasWeatherData, useDayWeather, weatherKind } from "./api";
import { WeatherIcon } from "./icons";
import "./weather.css";

/**
 * The chip itself: condition icon and max/min, only the parts that exist; named for screen readers.
 * A device copy also shows when it was fetched ("as of").
 */
export function WeatherChip({ entry }: { entry: DayWeather & { asOf?: string | null } }) {
  const { t, i18n } = useTranslation("weather");
  if (!hasWeatherData(entry)) return null;
  const condition = weatherKind(entry.weather_code);
  const max = entry.temp_max === null ? null : Math.round(entry.temp_max);
  const min = entry.temp_min === null ? null : Math.round(entry.temp_min);
  const temps = [max !== null ? `${max}°` : null, min !== null ? `${min}°` : null].filter(Boolean);
  const asOf = entry.asOf ? formatAsOf(entry.asOf, i18n.language) : null;
  const spoken = [
    condition
      ? entry.location_name
        ? t("in", { condition: condition.label, place: entry.location_name })
        : condition.label
      : entry.location_name
        ? t("forecastFor", { place: entry.location_name })
        : null,
    max !== null ? t("high", { value: max }) : null,
    min !== null ? t("low", { value: min }) : null,
    asOf ? t("asOf", { time: asOf }) : null,
  ].filter(Boolean);
  return (
    <span className="day-stats__chip weather-chip" role="group" aria-label={spoken.join(", ")}>
      {condition && <WeatherIcon kind={condition.kind} />}
      {temps.join(" / ")}
      {asOf && <span className="weather-chip__asof">{t("asOf", { time: asOf })}</span>}
    </span>
  );
}

/** Forecast chip for one day; renders nothing for days without data. */
export function DayWeatherChip({ tripId, dayId }: { tripId: string; dayId: string }) {
  const entry = useDayWeather(tripId, dayId);
  return entry && hasWeatherData(entry) ? <WeatherChip entry={entry} /> : null;
}
