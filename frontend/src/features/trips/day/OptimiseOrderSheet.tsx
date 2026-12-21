import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { Sheet } from "../../../shared/ui/Sheet";
import { fetchTravelMatrix, type PlaceBrief, type Stop } from "../api";
import { isPinned, matrixCost, optimiseOrder, UNUSABLE_COST, type OptimiseResult } from "./optimiseOrder";
import { formatDistance, formatDuration } from "./stats";
import "../create-trip-sheet.css";
import "./day.css";

/** The matrix endpoint takes 2 to 26 points, the start place included. */
export const MATRIX_MAX_POINTS = 26;

interface Props {
  tripId: string;
  dayId: string;
  /** The day's stops in their current order. */
  stops: Stop[];
  /** Where the day's route starts (previous night, stay or trip origin), if known. */
  start: PlaceBrief | null;
  onApply: (order: string[]) => void;
  onClose: () => void;
}

/**
 * Preview of a shorter stop order for one day. The straight-line result shows at once; online, the
 * travel-time matrix replaces it when it covers every leg that matters. Any failure keeps the
 * straight-line result silently. Nothing changes until Apply.
 */
export function OptimiseOrderSheet({ tripId, dayId, stops, start, onApply, onClose }: Props) {
  const { t } = useTranslation("day");
  const online = useOnlineStatus();
  const stopIds = stops.map((s) => s.id);
  // The stop ids the user opened the sheet on: Apply is blocked once sync changes the day's stops.
  const [openedWith] = useState(() => stopIds.join("|"));
  const stopsChanged = stopIds.join("|") !== openedWith;
  const pointCount = stops.length + (start ? 1 : 0);
  const usable = online && pointCount >= 2 && pointCount <= MATRIX_MAX_POINTS;

  const straight = useMemo(() => optimiseOrder(stops, start), [stops, start]);
  const matrix = useQuery({
    queryKey: ["trips", tripId, "days", dayId, "travel-matrix", start?.id ?? null, ...stopIds],
    queryFn: () => fetchTravelMatrix(tripId, dayId, stopIds, start?.id ?? null),
    enabled: usable,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const timed = useMemo<{ result: OptimiseResult } | null>(() => {
    const m = matrix.data;
    if (!m) return null;
    const index = new Map(m.point_ids.map((id, i) => [id, i]));
    const result = optimiseOrder(
      stops,
      start,
      matrixCost((from, to) => {
        const i = index.get(from);
        const j = index.get(to);
        return i === undefined || j === undefined ? null : m.durations_s[i]?.[j];
      }),
    );
    // A leg without a duration costs UNUSABLE_COST: never show that, keep the straight-line result.
    return result.totalBefore < UNUSABLE_COST && result.totalAfter < UNUSABLE_COST ? { result } : null;
  }, [matrix.data, stops, start]);

  const result = timed?.result ?? straight;
  const names = new Map(stops.map((s) => [s.id, s.place.name]));
  const checking = usable && matrix.isPending;
  const format = timed ? formatDuration : formatDistance;

  return (
    <Sheet label={t("optimise.title")} onClose={onClose}>
      <h2 className="sheet__title">{t("optimise.title")}</h2>
      {start && <p className="sheet__text">{t("optimise.start", { name: start.name })}</p>}
      {/* Not while the matrix is loading: the line would say straight line and then flip to travel time. */}
      {!checking && <p className="sheet__text">{timed ? t("optimise.basisTime") : t("optimise.basisDistance")}</p>}
      {result.changed ? (
        <>
          <dl className="optimise__totals">
            <div className="optimise__total">
              <dt>{t("optimise.before")}</dt>
              <dd>{format(result.totalBefore)}</dd>
            </div>
            <div className="optimise__total">
              <dt>{t("optimise.after")}</dt>
              <dd>{format(result.totalAfter)}</dd>
            </div>
          </dl>
          <ol className="optimise__order" aria-label={t("optimise.stops")}>
            {result.order.map((id) => (
              <li key={id}>{names.get(id)}</li>
            ))}
          </ol>
          {stops.some(isPinned) && <p className="sheet__text">{t("optimise.timedNote")}</p>}
        </>
      ) : (
        <p className="sheet__text" role="status">
          {t("optimise.best")}
        </p>
      )}
      {stopsChanged && (
        <p className="sheet__text" role="status">
          {t("optimise.stopsChanged")}
        </p>
      )}
      {checking && (
        <p className="sheet__text" role="status">
          {t("optimise.refining")}
        </p>
      )}
      <div className="sheet__row">
        <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
          {t("optimise.cancel")}
        </button>
        {result.changed && (
          <button
            type="button"
            className="sheet__button"
            disabled={checking || stopsChanged}
            onClick={() => {
              onApply(result.order);
              onClose();
            }}
          >
            {t("optimise.apply")}
          </button>
        )}
      </div>
    </Sheet>
  );
}
