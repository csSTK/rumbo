import { queryOptions, useQuery } from "@tanstack/react-query";
import { apiFetch } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";

export interface DayWeather {
  day_id: string;
  date: string;
  /** WMO weather interpretation code. */
  weather_code: number;
  temp_max: number;
  temp_min: number;
  precipitation_mm: number;
  precipitation_probability: number | null;
  wind_gusts_kmh: number;
  location_name: string;
}

export type WeatherKind = "clear" | "partly" | "cloudy" | "fog" | "drizzle" | "rain" | "snow" | "showers" | "thunder";

/** WMO code -> kind and a plain label. Unknown codes read as cloudy. */
export function weatherKind(code: number): { kind: WeatherKind; label: string } {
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
export function useDayWeather(tripId: string, dayId: string | null): DayWeather | undefined {
  const rows = useQuery(weatherQuery(tripId)).data;
  return dayId ? rows?.find((w) => w.day_id === dayId) : undefined;
}

const metaKey = (tripId: string) => `weather:${tripId}`;

/**
 * A trip's forecast. Every successful fetch is kept in the Dexie `meta` table; when the request
 * fails (offline) the last stored copy answers.
 */
export const weatherQuery = (tripId: string) =>
  queryOptions({
    queryKey: ["trips", tripId, "weather"],
    queryFn: async (): Promise<DayWeather[]> => {
      try {
        const rows = await apiFetch<DayWeather[]>(`/trips/${tripId}/weather`);
        await db.setMeta(metaKey(tripId), rows);
        return rows;
      } catch (error) {
        const stored = await db.getMeta<DayWeather[]>(metaKey(tripId));
        if (stored) return stored;
        throw error;
      }
    },
    staleTime: 30 * 60 * 1000,
    networkMode: "always",
  });
