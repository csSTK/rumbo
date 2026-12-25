import { useTranslation } from "react-i18next";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { tollBadgeText, type TollInfo } from "../../tolls/api";
import { type DayWeatherView, hasWeatherData } from "../../weather/api";
import { WeatherChip } from "../../weather/DayWeatherChip";
import type { DayHolidays } from "../../holidays/api";
import { HolidayChips } from "../../holidays/HolidayBadge";
import { ClockIcon, RouteIcon } from "./icons";
import { formatBudget, formatDistance, formatDuration, type Summary } from "./stats";

interface Props {
  /** "Day" or "Trip": names the group for screen readers. */
  scope: "Day" | "Trip";
  summary: Summary;
  budget: { minor: number; currency: string } | null;
  /** Days covered when `scope` is Trip (budget is per day); null for one day. */
  dayCount: number | null;
  canEdit: boolean;
  /** City trip: legs are walked, so wording says walk and no toll hint is shown. */
  walking?: boolean;
  /** Road trip without a vehicle: the only case where the vehicle hint makes sense. */
  suggestVehicle?: boolean;
  retrying: boolean;
  /** The cached toll table; unset until known. */
  tolls?: TollInfo[];
  /** The selected day's forecast, when there is one. */
  weather?: DayWeatherView;
  /** The selected day's public holidays, when there are any. */
  holidays?: DayHolidays;
  onRetry: () => void;
  /** The routing provider failed on the last recompute: says "Routing unavailable" instead of the unknown time. */
  routingUnavailable?: boolean;
}

/** Stat chips: drive (or walk) time, distance, budget, toll hint. Unknown legs are said plainly, editors can retry. */
export function DayStats({ scope, summary, budget, dayCount, canEdit, retrying, onRetry, routingUnavailable, tolls, weather, holidays, walking = false, suggestVehicle = false }: Props) {
  const { t } = useTranslation("day");
  const online = useOnlineStatus();
  const showDrive = summary.applicable && summary.count > 0;
  const tollText = walking ? "" : tollBadgeText(summary.tollCountries, tolls);
  const known = summary.count - summary.unknown > 0;
  if (!showDrive && !budget && !holidays && !(weather && hasWeatherData(weather)) && (summary.applicable || !suggestVehicle)) return null;
  return (
    <div className="day-stats" role="group" aria-label={t(scope === "Day" ? "stats.day" : "stats.trip")}>
      {showDrive && known && (
        <>
          <span className="day-stats__chip">
            <ClockIcon />
            {formatDuration(summary.seconds)}
          </span>
          <span className="day-stats__chip">
            <RouteIcon />
            {formatDistance(summary.meters)}
          </span>
        </>
      )}
      {!summary.applicable && suggestVehicle && (
        <span className="day-stats__chip day-stats__chip--muted">{t("stats.addVehicle")}</span>
      )}
      {showDrive && summary.unknown > 0 && (
        <span className="day-stats__chip day-stats__chip--muted">
          {t(routingUnavailable ? "stats.routingUnavailable" : walking ? "stats.timeUnknownWalking" : "stats.timeUnknownDriving")}
          {canEdit && (
            <button type="button" className="day-stats__retry" disabled={retrying || !online}
              title={online ? undefined : t("stats.needsConnection")}
              onClick={onRetry}
            >
              {t("stats.retry")}
            </button>
          )}
        </span>
      )}
      {tollText && (
        <span className="day-stats__chip day-stats__chip--muted">{tollText}</span>
      )}
      {weather && hasWeatherData(weather) && <WeatherChip entry={weather} />}
      {holidays && <HolidayChips entry={holidays} />}
      {budget && (
        <span className="day-stats__chip">{formatBudget(budget.minor, budget.currency, dayCount)}</span>
      )}
    </div>
  );
}
