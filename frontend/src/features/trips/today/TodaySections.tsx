import type { Day } from "../api";

import { IndoorIdeasCard } from "../../indoor/IndoorIdeasCard";
import { TodayJournal } from "../../journal/TodayJournal";
import { TodayTransfer } from "./TodayTransfer";
import { TodayLodging } from "./TodayLodging";
import { TodayBookings } from "./TodayBookings";
import { TodaySpending } from "./TodaySpending";
import { TodayEssentials } from "./TodayEssentials";

export interface TodaySectionProps {
  tripId: string;
  /** Today's day of the trip; null when nothing was planned for it. */
  day: Day | null;
  /** The local date being shown (YYYY-MM-DD, in the day's time zone). */
  date: string;
  /** IANA zone of today's day (null: device zone); instants are shown and compared in it. */
  timeZone: string | null;
}

/**
 * Extension point below the stops. Later beads add their section here as one component each:
 * Each section reads its own data from the local store and renders nothing when it has nothing to show.
 */
export function TodaySections(props: TodaySectionProps) {
  return (
    <div data-today-section="extensions" className="today__sections">
      <TodayTransfer {...props} />
      {props.day && <IndoorIdeasCard tripId={props.tripId} day={props.day} dayDate={props.date} today={props.date} />}
      <TodayLodging {...props} />
      <TodayBookings {...props} />
      <TodaySpending {...props} />
      <TodayEssentials {...props} />
      <TodayJournal tripId={props.tripId} dayId={props.day?.id ?? null} />
    </div>
  );
}
