import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import type { Stop } from "../api";
import {
  DEFAULT_TRANSIT_TIME,
  departureFor,
  readTransitTime,
  useStoredTransitPlan,
  transitPlanQuery,
  useTransitAvailable,
  writeTransitTime,
} from "./api";
import { TransitPlanView } from "./TransitPlanView";

interface Props {
  tripId: string;
  from: Stop;
  to: Stop;
  /** The day's date (YYYY-MM-DD). */
  date: string;
  /** IANA zone of the start place. */
  zone: string | null;
}

/** The error text key for a failed plan request: server answers by code, anything else is "offline". */
export function errorKey(error: unknown): string {
  if (!(error instanceof ApiError)) return "transit.errors.offline";
  if (error.code === "transit_daily_limit") return "transit.errors.dailyLimit";
  if (error.status === 429) return "transit.errors.rateLimited";
  if (error.status === 503) return "transit.errors.unavailable";
  return "transit.errors.loadFailed";
}

const isTime = (v: string) => /^\d{2}:\d{2}$/.test(v);

/** Time picker plus the plan for one leg of a city-trip day. Read only: nothing is written to the trip. */
export function TransitPlanPanel({ tripId, from, to, date, zone }: Props) {
  const { t } = useTranslation("day");
  const online = useOnlineStatus();
  const { sourcesUrl } = useTransitAvailable();
  const inputId = useId();
  const [time, setTime] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void readTransitTime(tripId, from.id, to.id).then((v) => live && setTime(v));
    return () => {
      live = false;
    };
  }, [tripId, from.id, to.id]);

  const at = time && isTime(time) ? departureFor(date, time, zone) : null;
  // Plans load on demand only: the time picked when "Load plan" was pressed. Until then the stored copy shows.
  const [requested, setRequested] = useState<string | null>(null);
  const stored = useStoredTransitPlan(tripId, from.id, to.id);
  const query = useQuery({
    ...transitPlanQuery(tripId, from.id, to.id, requested ?? ""),
    enabled: requested !== null,
    retry: false,
  });
  const plan = query.data ?? stored;

  function load() {
    if (at === null) return;
    if (at === requested) void query.refetch();
    else setRequested(at);
  }

  function change(value: string) {
    setTime(value);
    if (isTime(value)) void writeTransitTime(tripId, from.id, to.id, value).catch(() => undefined);
  }

  return (
    <div className="transit-panel">
      <div className="transit-panel__picker">
        <label htmlFor={inputId} className="transit-panel__label">
          {t("transit.timeLabel", { place: from.place.name })}
        </label>
        <div className="transit-panel__row">
          <input
            id={inputId}
            type="time"
            className="transit-panel__time"
            value={time ?? DEFAULT_TRANSIT_TIME}
            disabled={time === null || !online}
            onChange={(e) => change(e.target.value)}
          />
          <button
            type="button"
            className="transit-panel__load"
            disabled={!online || at === null || query.isFetching}
            onClick={load}
          >
            {t("transit.load")}
          </button>
        </div>
        {!online && <p className="transit-panel__hint">{t("transit.needsConnection")}</p>}
      </div>
      {query.isFetching && !plan && (
        <p className="transit-panel__status" role="status">
          {t("transit.loading")}
        </p>
      )}
      {query.isError && (
        <p className="transit-panel__error" role="alert">
          {t(errorKey(query.error))}
        </p>
      )}
      {!query.isError && plan && <TransitPlanView plan={plan} zone={zone} sourcesUrl={sourcesUrl} />}
    </div>
  );
}
