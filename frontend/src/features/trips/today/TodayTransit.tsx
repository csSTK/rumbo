import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import type { Stop } from "../api";
import { transitPlanQuery, useStoredTransitPlan, useTransitAvailable } from "../transit/api";
import { errorKey } from "../transit/TransitPlanPanel";
import { TransitPlanView } from "../transit/TransitPlanView";

const SLOT_MS = 5 * 60_000;

/** `date` as an ISO instant snapped down to the server's 5-minute slot. */
const snapped = (date: Date) => new Date(Math.floor(date.getTime() / SLOT_MS) * SLOT_MS).toISOString();

interface Props {
  tripId: string;
  from: Stop;
  to: Stop;
  now: Date;
  /** IANA zone the times show in (the zone of today). */
  zone: string | null;
}

/**
 * "Transit now" on the next-leg card of a city trip: the plan for the leg with the departure set to now,
 * loaded on demand and refreshable. Offline the stored plan for the leg (same copy as the day view) shows
 * with its own time; a plan whose departure has passed says so. Read only.
 */
export function TodayTransit({ tripId, from, to, now, zone }: Props) {
  const { t } = useTranslation("today");
  const online = useOnlineStatus();
  const { available, sourcesUrl } = useTransitAvailable();
  const [requested, setRequested] = useState<string | null>(null);
  // Fixed on mount so a clock tick never changes the query (and drops the shown plan) before the user acts.
  const [initialAt] = useState(() => snapped(now));
  const at = requested ?? initialAt;
  const query = useQuery({
    ...transitPlanQuery(tripId, from.id, to.id, at),
    enabled: available && requested !== null,
    retry: false,
  });
  const stored = useStoredTransitPlan(tripId, from.id, to.id);
  if (!available) return null;

  function load() {
    const next = snapped(new Date());
    if (next === requested) void query.refetch();
    else setRequested(next);
  }

  const plan = query.isError ? undefined : (query.data ?? stored);
  const departed = plan?.status === "ok" && plan.departure && new Date(plan.departure).getTime() < now.getTime();
  return (
    <div className="today__transit">
      <button type="button" className="today__button" disabled={!online || query.isFetching} onClick={load}>
        {requested !== null || plan ? t("transit.refresh") : t("transit.now")}
      </button>
      {!online && !plan && !query.isError && !query.isFetching && <p className="today__transit-hint">{t("transit.needsConnection", { ns: "day" })}</p>}
      {query.isFetching && !plan && (
        <p className="today__transit-hint" role="status">
          {t("transit.loading", { ns: "day" })}
        </p>
      )}
      {query.isError && (
        <p className="today__transit-error" role="alert">
          {t(errorKey(query.error), { ns: "day" })}
        </p>
      )}
      {departed && <p className="today__transit-hint">{t("transit.departed")}</p>}
      {plan && <TransitPlanView plan={plan} zone={zone} sourcesUrl={sourcesUrl} />}
    </div>
  );
}
