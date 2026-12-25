import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { holidaysQuery } from "../holidays/api";
import { useWeatherInvalidation, weatherQuery } from "../weather/api";
import { useTrip } from "./hooks";

/**
 * Refetches the trip's forecast and holidays when what they are fetched for changes on this device: a day's
 * stay, a stop's place or a stay's place, or the start date (it moves every day's date). Mounted once per
 * trip by TripShell, so Today and the pre-trip overview stay current while Plan is not open.
 */
export function useWeatherHolidayInvalidation(tripId: string): void {
  const client = useQueryClient();
  const { data: trip } = useTrip(tripId);
  const start = trip?.start_date;
  const last = useRef<{ tripId: string; start: string | null | undefined } | undefined>(undefined);
  useWeatherInvalidation(tripId);
  // The first loaded start date is the baseline, not a change.
  useEffect(() => {
    if (!trip || trip.id !== tripId) return;
    const previous = last.current;
    last.current = { tripId, start };
    if (previous && previous.tripId === tripId && previous.start !== start) {
      void client.invalidateQueries({ queryKey: holidaysQuery(tripId).queryKey });
      void client.invalidateQueries({ queryKey: weatherQuery(tripId).queryKey });
    }
  }, [start, trip, client, tripId]);
}

/** Mounts the invalidation for a trip's routes (see `useWeatherHolidayInvalidation`). */
export function WeatherHolidayInvalidation({ tripId }: { tripId: string }) {
  useWeatherHolidayInvalidation(tripId);
  return null;
}
