import { tripDate } from "../../shared/dates/calendar";
import { useDays, useTrip } from "./hooks";

/**
 * The day's current calendar date from the local store (trip start date plus position); undefined
 * while it is unknown (no day, no start date, store not loaded). Forecast and holiday rows carry
 * the date they were fetched for, so a row whose date differs from this one is stale.
 */
export function useDayDate(tripId: string, dayId: string | null): string | undefined {
  const start = useTrip(tripId).data?.start_date;
  const days = useDays(tripId);
  if (!dayId || !start || !days) return undefined;
  const day = days.find((d) => d.id === dayId);
  return day ? tripDate(start, day.position) : undefined;
}
