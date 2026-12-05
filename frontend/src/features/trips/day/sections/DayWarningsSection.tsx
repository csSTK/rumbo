import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Day, Issue, Leg, Stay, Trip } from "../../api";
import { useTolls } from "../../../tolls/api";
import { TollCard } from "../../../tolls/TollCard";
import { useDayWeather } from "../../../weather/api";
import { useDayHolidayRow } from "../../../holidays/api";
import { useOnlineStatus } from "../../../../shared/offline/useOnlineStatus";
import { SunLine } from "../../sun/SunLine";
import { DayStats } from "../DayStats";
import { legsForDay, summarize } from "../stats";
import { Warnings } from "../Warnings";

interface Props {
  tripId: string;
  trip: Trip | undefined;
  days: Day[];
  /** The open day, or null for the trip overview. */
  selected: Day | null;
  legs: Leg[];
  stays: Stay[] | undefined;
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

/** Sun line, stats, toll card, offline hint and warnings of the open day (or of the whole trip). */
export function DayWarningsSection({
  tripId,
  trip,
  days,
  selected,
  legs,
  stays,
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
  const summary = summarize(legsForDay(days, selected, legs));
  const shownIssues = selected ? issues.filter((i) => i.day_id === selected.id) : issues;
  return (
    <>
      {selected && <SunLine trip={trip} day={selected} stays={stays} />}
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
      />
      {!selected && !walking && <TollCard days={days} legs={legs} tolls={tolls} />}
      {!online && (
        <p className="day-sheet__hint">{t(walking ? "sheet.onlineOnlyWalking" : "sheet.onlineOnlyDriving")}</p>
      )}
      <Warnings key={selected?.id ?? "trip"} issues={shownIssues} action={action} tripId={tripId} role={role} />
    </>
  );
}
