import type { RouteLine } from "../map/TripMap";
import type { JournalTrack } from "../journal/api";

interface DayRoutesInput {
  /** The opened day, null in the overview. */
  dayId: string | null;
  /** The planned legs of the shown day (or all days in the overview). */
  planned: RouteLine[];
  /** Straight lines from and to the trip origin; they stay, the track does not cover them. */
  origin: RouteLine[];
  /** The opened day's imported GPX track; null/undefined while loading, offline, on error or when there is none. */
  track: JournalTrack | null | undefined;
}

/**
 * The map's route lines: the opened day's imported track replaces its planned legs (like the story does);
 * without a usable track for exactly that day, the planned legs stay. Day stats keep using the plan.
 */
export function dayRoutes({ dayId, planned, origin, track }: DayRoutesInput): RouteLine[] {
  if (dayId && track && track.day_id === dayId && track.geometry.coordinates.length >= 2) {
    return [{ id: `track-${dayId}`, coordinates: track.geometry.coordinates, computed: true }, ...origin];
  }
  return [...planned, ...origin];
}
