import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Day, Issue, Leg } from "../../api";
import { useTolls } from "../../../tolls/api";
import { TollCard } from "../../../tolls/TollCard";
import { useOriginLegs, useTrip } from "../../hooks";
import { useDayWeather } from "../../../weather/api";
import { useDayHolidayRow } from "../../../holidays/api";
import { useOnlineStatus } from "../../../../shared/offline/useOnlineStatus";
import { DayStats } from "../DayStats";
import { legsForDay, summarize } from "../stats";
import { Warnings } from "../Warnings";

interface Props {
  tripId: string;
  days: Day[];
  /** The open day, or null for the trip overview. */
  selected: Day | null;
  legs: Leg[];
  issues: Issue[];
  dailyBudget: { minor: number; currency: string } | null;
  role: "owner" | "editor" | "viewer";
  canEdit: boolean;
  walking: boolean;
  onRetryLegs: () => void;
  retryingLegs: boolean;
  routingUnavailable?: boolean;
  /** Extra action under a warning (add a place to sleep, suggest chargers). */
  action: (issue: Issue) => ReactNode;
}

/** Stats, toll card, offline hint and warnings of the open day (or of the whole trip). */
export function DayWarningsSection({
  tripId,
  days,
  selected,
  legs,
  issues,
  dailyBudget,
  role,
  canEdit,
  walking,
  onRetryLegs,
  retryingLegs,
  routingUnavailable,
  action,
}: Props) {
  const { t } = useTranslation("day");
  const tolls = useTolls().data;
  const weather = useDayWeather(tripId, selected?.id ?? null);
  const holidays = useDayHolidayRow(tripId, selected?.id ?? null);
  const online = useOnlineStatus();
  const trip = useTrip(tripId).data;
  const originLegs = useOriginLegs(tripId);
  const summary = summarize(legsForDay(days, selected, legs, originLegs ?? []));
  const shownIssues = selected ? issues.filter((i) => i.day_id === selected.id) : issues;
  return (
    <>
      <DayStats
        scope={selected ? "Day" : "Trip"}
        summary={summary}
        budget={dailyBudget}
        dayCount={selected ? null : days.length}
        canEdit={canEdit}
        retrying={retryingLegs}
        onRetry={onRetryLegs}
        routingUnavailable={routingUnavailable}
        tolls={tolls}
        weather={weather}
        holidays={holidays}
        walking={walking}
        suggestVehicle={trip?.travel_style === "road_trip" && trip.vehicle_profile == null}
      />
      {!selected && !walking && <TollCard days={days} legs={legs} originLegs={originLegs} tolls={tolls} />}
      {!online && (
        <p className="day-sheet__hint">{t(walking ? "sheet.onlineOnlyWalking" : "sheet.onlineOnlyDriving")}</p>
      )}
      <Warnings key={selected?.id ?? "trip"} issues={shownIssues} action={action} tripId={tripId} role={role} />
    </>
  );
}
