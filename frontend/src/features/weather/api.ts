import { queryOptions, useQuery } from "@tanstack/react-query";
import { ApiError, apiFetch } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";

export interface DayWeather {
  day_id: string;
  date: string;
  /** WMO weather interpretation code. */
  weather_code: number | null;
  temp_max: number | null;
  temp_min: number | null;
  precipitation_mm: number | null;
  precipitation_probability: number | null;
  wind_gusts_kmh: number | null;
  /** Null when the place of the day is unknown. */
  location_name: string | null;
}

/** A day's forecast entry; `asOf` is the fetch time when the forecast comes from the device copy. */
export type DayWeatherView = DayWeather & { asOf: string | null };

/** Whether a forecast entry has anything the chip can show. */
export const hasWeatherData = (w: DayWeather) => w.weather_code !== null || w.temp_max !== null || w.temp_min !== null;

export type WeatherKind = "clear" | "partly" | "cloudy" | "fog" | "drizzle" | "rain" | "snow" | "showers" | "thunder";

/** WMO code -> kind and a plain label. Unknown codes read as cloudy; a missing code gives null. */
export function weatherKind(code: number | null): { kind: WeatherKind; label: string } | null {
  if (code === null) return null;
  if (code === 0) return { kind: "clear", label: "Clear" };
  if (code <= 2) return { kind: "partly", label: "Partly cloudy" };
  if (code === 3) return { kind: "cloudy", label: "Overcast" };
  if (code === 45 || code === 48) return { kind: "fog", label: "Fog" };
  if (code >= 51 && code <= 57) return { kind: "drizzle", label: "Drizzle" };
  if ((code >= 61 && code <= 67) || code === 80 || code === 81) return { kind: "rain", label: "Rain" };
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return { kind: "snow", label: "Snow" };
  if (code === 82) return { kind: "showers", label: "Heavy showers" };
  if (code >= 95) return { kind: "thunder", label: "Thunderstorm" };
  return { kind: "cloudy", label: "Cloudy" };
}

/** The forecast entry of one day, if there is one. */
export function useDayWeather(tripId: string, dayId: string | null): DayWeatherView | undefined {
  const result = useQuery(weatherQuery(tripId)).data;
  const entry = dayId ? result?.rows.find((w) => w.day_id === dayId) : undefined;
  if (!entry) return undefined;
  return { ...entry, asOf: result?.fromDevice ? result.fetchedAt : null };
}

/**
 * "As of" time of a device copy in the user's locale, e.g. "9:41" for today and "10 Nov, 9:41"
 * otherwise. Null when the stored time is not a date.
 */
export function formatAsOf(iso: string, locale?: string, now = new Date()): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const sameDay = at.toDateString() === now.toDateString();
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
  return new Intl.DateTimeFormat(locale, options).format(at);
}

interface StoredForecast {
  rows: DayWeather[];
  /** ISO time of the successful fetch. */
  fetchedAt: string;
}

interface WeatherResult {
  rows: DayWeather[];
  fetchedAt: string;
  /** True when the request failed and the device copy answered. */
  fromDevice: boolean;
}

const metaKey = (tripId: string) => `weather:${tripId}`;

/** Copies stored before the fetch time was kept are not served; the next online fetch replaces them. */
const isStoredForecast = (value: unknown): value is StoredForecast =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as StoredForecast).rows) &&
  typeof (value as StoredForecast).fetchedAt === "string";

/**
 * A trip's forecast. Every successful fetch is kept with its fetch time in the Dexie `meta` table;
 * when the request fails without a server answer (offline) the last stored copy answers. Any server
 * error is thrown, and 401/403/404 also drop the copy.
 */
export const weatherQuery = (tripId: string) =>
  queryOptions({
    queryKey: ["trips", tripId, "weather"],
    queryFn: async (): Promise<WeatherResult> => {
      try {
        const rows = await apiFetch<DayWeather[]>(`/trips/${tripId}/weather`);
        const fetchedAt = new Date().toISOString();
        await db.setMeta(metaKey(tripId), { rows, fetchedAt } satisfies StoredForecast);
        return { rows, fetchedAt, fromDevice: false };
      } catch (error) {
        if (error instanceof ApiError) {
          // The server answered: no device copy for a session that is gone or a trip that is no longer ours.
          if (error.status === 401 || error.status === 403 || error.status === 404) {
            await db.meta.delete(metaKey(tripId)).catch(() => undefined);
          }
          throw error;
        }
        const stored = await db.getMeta<unknown>(metaKey(tripId)).catch(() => undefined);
        if (isStoredForecast(stored)) return { rows: stored.rows, fetchedAt: stored.fetchedAt, fromDevice: true };
        throw error;
      }
    },
    staleTime: 30 * 60 * 1000,
    networkMode: "always",
  });
