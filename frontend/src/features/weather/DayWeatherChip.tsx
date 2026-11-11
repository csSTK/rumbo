import { useQuery } from "@tanstack/react-query";
import { meQuery } from "../auth/api";
import { type DayWeather, formatAsOf, hasWeatherData, useDayWeather, weatherKind } from "./api";
import { WeatherIcon } from "./icons";
import "./weather.css";

/**
 * The chip itself: condition icon and max/min, only the parts that exist; named for screen readers.
 * A device copy also shows when it was fetched ("as of").
 */
export function WeatherChip({ entry }: { entry: DayWeather & { asOf?: string | null } }) {
  const locale = useQuery({ ...meQuery, enabled: !!entry.asOf }).data?.locale;
  if (!hasWeatherData(entry)) return null;
  const condition = weatherKind(entry.weather_code);
  const max = entry.temp_max === null ? null : Math.round(entry.temp_max);
  const min = entry.temp_min === null ? null : Math.round(entry.temp_min);
  const temps = [max !== null ? `${max}°` : null, min !== null ? `${min}°` : null].filter(Boolean);
  const place = entry.location_name ? ` in ${entry.location_name}` : "";
  const asOf = entry.asOf ? formatAsOf(entry.asOf, locale) : null;
  const spoken = [
    condition ? `${condition.label}${place}` : entry.location_name ? `Forecast for ${entry.location_name}` : null,
    max !== null ? `high ${max} degrees` : null,
    min !== null ? `low ${min} degrees` : null,
    asOf ? `as of ${asOf}` : null,
  ].filter(Boolean);
  return (
    <span className="day-stats__chip weather-chip" role="group" aria-label={spoken.join(", ")}>
      {condition && <WeatherIcon kind={condition.kind} />}
      {temps.join(" / ")}
      {asOf && <span className="weather-chip__asof">as of {asOf}</span>}
    </span>
  );
}

/** Forecast chip for one day; renders nothing for days without data. */
export function DayWeatherChip({ tripId, dayId }: { tripId: string; dayId: string }) {
  const entry = useDayWeather(tripId, dayId);
  return entry && hasWeatherData(entry) ? <WeatherChip entry={entry} /> : null;
}
