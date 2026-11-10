import { type DayWeather, useDayWeather, weatherKind } from "./api";
import { WeatherIcon } from "./icons";
import "./weather.css";

/** The chip itself: condition icon and max/min, named for screen readers. */
export function WeatherChip({ entry }: { entry: DayWeather }) {
  const { kind, label } = weatherKind(entry.weather_code);
  const max = Math.round(entry.temp_max);
  const min = Math.round(entry.temp_min);
  return (
    <span
      className="day-stats__chip weather-chip"
      role="group"
      aria-label={`${label} in ${entry.location_name}, high ${max} degrees, low ${min} degrees`}
    >
      <WeatherIcon kind={kind} />
      {max}° / {min}°
    </span>
  );
}

/** Forecast chip for one day; renders nothing for days without data. */
export function DayWeatherChip({ tripId, dayId }: { tripId: string; dayId: string }) {
  const entry = useDayWeather(tripId, dayId);
  return entry ? <WeatherChip entry={entry} /> : null;
}
