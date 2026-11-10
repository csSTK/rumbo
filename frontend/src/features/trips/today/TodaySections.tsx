import type { Day } from "../api";

export interface TodaySectionProps {
  tripId: string;
  /** Today's day of the trip. */
  day: Day;
  /** The local date being shown (YYYY-MM-DD, in the day's time zone). */
  date: string;
}

/**
 * Extension point below the stops. Later beads add their section here as one component each:
 * - rumbo-1ci.2: today's bookings (`<TodayBookings {...props} />`)
 * - rumbo-1ci.3: today's spending vs the daily budget (`<TodaySpending {...props} />`)
 * Each section reads its own data from the local store and renders nothing when it has nothing to show.
 */
export function TodaySections(_props: TodaySectionProps) {
  return <div data-today-section="extensions" />;
}
