import type { DayWeather } from "./api";

/** Probability (percent) from which a day counts as rainy. */
const RAIN_PROBABILITY_PERCENT = 60;

/** Precipitation (mm) from which a day counts as rainy. */
const RAIN_MM = 5;

/**
 * WMO codes that mean rain, snow, showers or thunder: 61-67, 71-77, 80-82, 85-86, 95-99.
 * Drizzle (51-57) and fog are not rain on their own.
 */
function isWetWeatherCode(code: number): boolean {
  return (
    (code >= 61 && code <= 67) ||
    (code >= 71 && code <= 77) ||
    (code >= 80 && code <= 82) ||
    (code >= 85 && code <= 86) ||
    (code >= 95 && code <= 99)
  );
}

/**
 * Whether a day's forecast is rainy: probability >= 60 %, or >= 5 mm of precipitation, or a wet
 * WMO code. A missing row, or one where all three values are null, is not rainy.
 */
export function isRainyForecast(day: DayWeather | undefined): boolean {
  if (!day) return false;
  const { precipitation_probability: probability, precipitation_mm: mm, weather_code: code } = day;
  if (probability === null && mm === null && code === null) return false;
  if (probability !== null && probability >= RAIN_PROBABILITY_PERCENT) return true;
  if (mm !== null && mm >= RAIN_MM) return true;
  return code !== null && isWetWeatherCode(code);
}

/**
 * Whether a day is close enough to act on a rain forecast: only today and tomorrow. Both dates are
 * YYYY-MM-DD in the trip's local calendar (see `shared/dates/calendar.ts` `calendarDate`).
 */
export function isInRainWindow(dayDate: string, today: string): boolean {
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return dayDate === today || dayDate === tomorrow;
}
