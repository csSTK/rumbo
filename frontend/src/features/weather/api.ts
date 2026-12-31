import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ApiError, apiFetch } from "../../shared/api/apiFetch";
import { i18n } from "../../shared/i18n";
import { db } from "../../shared/offline/db";
import { useDays, useStays } from "../trips/hooks";
import { useDayDate } from "../trips/useDayDate";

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
  const of = (kind: WeatherKind, key: string = kind) => ({ kind, label: i18n.t(`weather:condition.${key}`) });
  if (code === 0) return of("clear");
  if (code <= 2) return of("partly");
  if (code === 3) return of("cloudy");
  if (code === 45 || code === 48) return of("fog");
  if (code >= 51 && code <= 57) return of("drizzle");
  if ((code >= 61 && code <= 67) || code === 80 || code === 81) return of("rain");
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return of("snow");
  if (code === 82) return of("showers");
  if (code >= 95) return of("thunder");
  return of("cloudy", "fallback");
}

/** The forecast entry of one day, if there is one. */
export function useDayWeather(tripId: string, dayId: string | null): DayWeatherView | undefined {
  const result = useQuery(weatherQuery(tripId)).data;
  const currentDate = useDayDate(tripId, dayId);
  const entry = dayId ? result?.rows.find((w) => w.day_id === dayId) : undefined;
  // A row fetched for another date (the start date moved) is not shown, online or from the device copy.
  if (!entry || (currentDate !== undefined && entry.date !== currentDate)) return undefined;
  return { ...entry, asOf: result?.fromDevice ? result.fetchedAt : null };
}

/**
 * "As of" time of a device copy, always on a 24-hour clock: "09:41" or "21:41" for today and "10 Nov, 21:41"
 * otherwise. Null when the stored time is not a date.
 */
export function formatAsOf(iso: string, locale: string = i18n.language, now = new Date()): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const sameDay = at.toDateString() === now.toDateString();
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
    : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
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

/**
 * Refetches the trip's forecast when what decides a day's place changes in the local store: a day's
 * stay, its stops' places or a stay's place. The first loaded state is the baseline, not a change.
 */
export function useWeatherInvalidation(tripId: string): void {
  const queryClient = useQueryClient();
  const days = useDays(tripId);
  const stays = useStays(tripId);
  const signature =
    days && stays
      ? JSON.stringify([
          days.map((d) => [d.id, d.stay_id, d.stops.map((s) => s.place_id)]),
          stays.map((s) => [s.id, s.place_id]),
        ])
      : undefined;
  const last = useRef<{ tripId: string; signature: string } | undefined>(undefined);
  useEffect(() => {
    if (signature === undefined) return;
    const previous = last.current;
    last.current = { tripId, signature };
    if (previous && previous.tripId === tripId && previous.signature !== signature) {
      void queryClient.invalidateQueries({ queryKey: weatherQuery(tripId).queryKey });
    }
  }, [queryClient, tripId, signature]);
}
