import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { holidaysQuery } from "../holidays/api";
import { useWeatherInvalidation, weatherQuery } from "../weather/api";
import { feasibilityQuery, scheduleKeys, type Trip } from "./api";

/** Trip fields the server-side feasibility and schedule checks read. */
export function tripCheckInputs(trip: Trip | undefined): string | null {
  if (!trip) return null;
  return JSON.stringify([
    trip.start_date,
    trip.end_date,
    trip.travel_style,
    trip.vehicle_profile,
    trip.vehicle_height_m,
    trip.vehicle_width_m,
    trip.vehicle_length_m,
    trip.vehicle_weight_t,
    trip.max_drive_minutes_per_day,
    trip.ev_range_km,
    trip.daily_budget_minor,
    trip.daily_budget_currency,
  ]);
}

/**
 * Refetches the trip's feasibility and schedule queries when an input to the checks changes on
 * this device: a local edit or a trip row pulled from another member. Local edits also refetch
 * once the outbox drains (TripPage), so the server has seen them by then.
 */
export function useTripCheckInvalidation(tripId: string, trip: Trip | undefined): void {
  const client = useQueryClient();
  const inputs = tripCheckInputs(trip);
  const last = useRef<string | null>(inputs);
  const start = trip?.start_date;
  const lastStart = useRef<string | null | undefined>(start);
  useWeatherInvalidation(tripId);
  useEffect(() => {
    if (last.current !== null && inputs !== null && inputs !== last.current) {
      void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey });
      void client.invalidateQueries({ queryKey: scheduleKeys(tripId) });
    }
    if (inputs !== null) last.current = inputs;
  }, [inputs, client, tripId]);
  // Moving the start date moves every day's date: forecasts and holidays are fetched per date.
  useEffect(() => {
    if (trip && lastStart.current !== undefined && start !== lastStart.current) {
      void client.invalidateQueries({ queryKey: holidaysQuery(tripId).queryKey });
      void client.invalidateQueries({ queryKey: weatherQuery(tripId).queryKey });
    }
    if (trip) lastStart.current = start;
  }, [start, trip, client, tripId]);
}
