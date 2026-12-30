import { type ReactNode, useState } from "react";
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
import { dateOfPosition } from "../transportDefaults";
import { HOURS_CODES, isConfirmedOpen } from "../../hours/confirmed";
import { HoursConfirmNotice } from "../../hours/HoursConfirmNotice";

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
  /** The trip's first date; without one nothing can be confirmed. */
  startDate: string | null;
  /** Writes (date) or takes back (null) "it's open" on a stop; to the device first, so it works offline. */
  onConfirmOpen: (stopId: string, date: string | null) => void;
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
  startDate,
  onConfirmOpen,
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

  const stopWithDate = (stopId: string | null) => {
    const day = days.find((d) => d.stops.some((s) => s.id === stopId));
    const stop = day?.stops.find((s) => s.id === stopId);
    return day && stop ? { stop, date: dateOfPosition(startDate, day.position) } : null;
  };
  const isConfirmed = (stopId: string) => {
    const found = stopWithDate(stopId);
    return found !== null && isConfirmedOpen(found.stop, found.date);
  };

  // The stop last confirmed from a warning here (`seen` once the local write showed up), and the one
  // taken back again with the line's Undo. Both lines go with the day they belong to.
  const scope = selected?.id ?? null;
  const [confirmed, setConfirmed] = useState<{ scope: string | null; stopId: string; name: string; seen: boolean; undoing: boolean } | null>(null);
  const [undone, setUndone] = useState<{ scope: string | null; stopId: string; name: string } | null>(null);
  if (confirmed) {
    const now = isConfirmed(confirmed.stopId);
    if (confirmed.scope !== scope) setConfirmed(null);
    else if (now && !confirmed.seen) setConfirmed({ ...confirmed, seen: true });
    else if (!now && confirmed.seen) {
      // Undone here or elsewhere, moved or deleted: the line must not come back with a later sync.
      if (confirmed.undoing) setUndone({ scope, stopId: confirmed.stopId, name: confirmed.name });
      setConfirmed(null);
    }
  }
  if (undone && (undone.scope !== scope || isConfirmed(undone.stopId))) setUndone(null);

  /** "It's open / I've booked" on an opening-hours warning, else the caller's action. */
  const warningAction = (issue: Issue) => {
    if (!canEdit || !HOURS_CODES.has(issue.code)) return action(issue);
    const target = stopWithDate(issue.stop_id);
    if (!target || target.date === null) return null;
    const { stop, date } = target;
    return (
      <button
        type="button"
        className="day-sheet__secondary"
        onClick={() => {
          setUndone(null);
          setConfirmed({ scope, stopId: stop.id, name: stop.place.name, seen: false, undoing: false });
          onConfirmOpen(stop.id, date);
        }}
      >
        {t("hours:confirm")}
      </button>
    );
  };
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
      <Warnings key={selected?.id ?? "trip"} issues={shownIssues} action={warningAction} tripId={tripId} role={role} />
      {canEdit && (
        <HoursConfirmNotice
          name={confirmed?.seen ? confirmed.name : null}
          undone={undone}
          onUndo={() => {
            if (!confirmed) return;
            setConfirmed({ ...confirmed, undoing: true });
            onConfirmOpen(confirmed.stopId, null);
          }}
        />
      )}
    </>
  );
}
