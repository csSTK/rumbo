import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ApiError, apiFetch } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";
import { useDays, useStays } from "../trips/hooks";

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

/**
 * Refetches the trip's holidays when what decides a day's country changes in the local store: a
 * day's stay, its stops' places or a stay's place (local writes and sync pulls both land there).
 * The first loaded state is the baseline, not a change.
 */
function useHolidaysInvalidation(tripId: string): void {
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
      void queryClient.invalidateQueries({ queryKey: holidaysQuery(tripId).queryKey });
    }
  }, [queryClient, tripId, signature]);
}

/** The holidays query of a trip, refetched when its days, stops or stays change. */
function useTripHolidays(tripId: string) {
  useHolidaysInvalidation(tripId);
  return useQuery(holidaysQuery(tripId));
}

/** The holiday row of one day (with its country); undefined for a day without holidays, an unknown day or no day. */
export function pickDayHolidayRow(rows: DayHolidays[] | undefined, dayId: string | null): DayHolidays | undefined {
  if (!dayId) return undefined;
  const row = rows?.find((r) => r.day_id === dayId);
  return row && row.holidays.length > 0 ? row : undefined;
}

/** The day's holidays with its country, or undefined when the day has none. */
export function useDayHolidayRow(tripId: string, dayId: string | null): DayHolidays | undefined {
  const rows = useTripHolidays(tripId).data?.rows;
  return pickDayHolidayRow(rows, dayId);
}

/** Countries (ISO 3166-1 alpha-2) whose local holiday names are already in this UI language. */
const LOCAL_NAME_COUNTRIES: Record<string, ReadonlySet<string>> = {
  de: new Set(["DE", "AT", "CH", "LI", "LU"]),
  es: new Set(["ES", "MX", "AR", "CO", "CL", "PE", "VE", "EC", "GT", "CU", "BO", "DO", "HN", "PY", "SV", "NI", "CR", "PA", "UY", "PR", "GQ"]),
  fr: new Set(["FR", "BE", "CH", "LU", "MC", "CA", "HT", "SN", "CI", "CM", "MG", "ML", "BF", "NE", "TG", "BJ", "GA", "CG", "CD", "DJ", "RE", "GP", "MQ", "GF", "NC", "PF"]),
};

/**
 * The names to show for one holiday: the local name, plus the English name when it differs, except
 * in the UI language of the country (German UI in AT, Spanish UI in MX, French UI in BE: the local
 * name is in that language there).
 */
export function holidayNames(h: HolidayName, country: string, language: string): string[] {
  const local = h.local_name.trim();
  const english = h.name.trim();
  if (!local) return english ? [english] : [];
  if (!english || english.toLowerCase() === local.toLowerCase()) return [local];
  if (LOCAL_NAME_COUNTRIES[language.toLowerCase().split("-")[0]]?.has(country.toUpperCase())) return [local];
  return [local, english];
}

/** The holidays of one day; none for a day without holidays, an unknown day or no day. */
export function pickDayHolidays(rows: DayHolidays[] | undefined, dayId: string | null): HolidayName[] {
  if (!dayId) return [];
  return rows?.find((r) => r.day_id === dayId)?.holidays ?? [];
}

/** The public holidays of one day, or an empty list. */
export function useDayHolidays(tripId: string, dayId: string | null): HolidayName[] {
  const rows = useTripHolidays(tripId).data?.rows;
  return pickDayHolidays(rows, dayId);
}

/** The holiday rows kept on this device for a trip (no request); empty when none were ever fetched. */
export async function readStoredHolidays(tripId: string): Promise<DayHolidays[]> {
  const stored = await db.getMeta<unknown>(metaKey(tripId)).catch(() => undefined);
  return isStoredHolidays(stored) ? stored.rows : [];
}
