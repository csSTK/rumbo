import { queryOptions, useQuery } from "@tanstack/react-query";
import { ApiError, apiFetch } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";

export interface HolidayName {
  /** Name in the language of the country. */
  local_name: string;
  /** English name. */
  name: string;
}

/** A trip day with at least one public holiday at its place; days without one are not listed. */
export interface DayHolidays {
  day_id: string;
  date: string;
  /** ISO 3166-1 alpha-2 country of the day's place. */
  country: string;
  holidays: HolidayName[];
}

interface StoredHolidays {
  rows: DayHolidays[];
  /** ISO time of the successful fetch. */
  fetchedAt: string;
}

export interface HolidaysResult {
  rows: DayHolidays[];
  fetchedAt: string;
  /** True when the request failed and the device copy answered. */
  fromDevice: boolean;
}

const metaKey = (tripId: string) => `holidays:${tripId}`;

const isStoredHolidays = (value: unknown): value is StoredHolidays =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as StoredHolidays).rows) &&
  typeof (value as StoredHolidays).fetchedAt === "string";

/**
 * A trip's public holidays per day. Every successful fetch is kept with its fetch time in the Dexie
 * `meta` table; when the request fails without a server answer (offline) the last stored copy
 * answers. Any server error is thrown, and 401/403/404 also drop the copy.
 */
export const holidaysQuery = (tripId: string) =>
  queryOptions({
    queryKey: ["trips", tripId, "holidays"],
    queryFn: async (): Promise<HolidaysResult> => {
      try {
        const rows = await apiFetch<DayHolidays[]>(`/trips/${tripId}/holidays`);
        const fetchedAt = new Date().toISOString();
        await db.setMeta(metaKey(tripId), { rows, fetchedAt } satisfies StoredHolidays);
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
        if (isStoredHolidays(stored)) return { rows: stored.rows, fetchedAt: stored.fetchedAt, fromDevice: true };
        throw error;
      }
    },
    staleTime: 30 * 60 * 1000,
    networkMode: "always",
  });

/** The holidays of one day; none for a day without holidays, an unknown day or no day. */
export function pickDayHolidays(rows: DayHolidays[] | undefined, dayId: string | null): HolidayName[] {
  if (!dayId) return [];
  return rows?.find((r) => r.day_id === dayId)?.holidays ?? [];
}

/** The public holidays of one day, or an empty list. */
export function useDayHolidays(tripId: string, dayId: string | null): HolidayName[] {
  const rows = useQuery(holidaysQuery(tripId)).data?.rows;
  return pickDayHolidays(rows, dayId);
}
