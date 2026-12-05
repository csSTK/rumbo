import { Fragment, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import type { Day, Leg, Stop, StopEta } from "../../api";
import { dateOfPosition } from "../transportDefaults";
import { DriveLegRow } from "../DriveLegRow";
import { LegConnector } from "../LegConnector";
import { isPinned } from "../optimiseOrder";
import { StopRow } from "../StopRow";

interface Props {
  tripId: string;
  day: Day;
  legs: Leg[];
  walking: boolean;
  canEdit: boolean;
  startDate: string | null;
  /** ETA per stop id from the server schedule. */
  etas: Map<string, StopEta>;
  /** Offline, unsynced edits or a cached schedule: shown times may not match. */
  etaOutdated: boolean;
  /** IANA zone per place id (city-trip transit legs). */
  zones: Map<string, string | null> | undefined;
  rows: MutableRefObject<HTMLElement[]>;
  announcement: string;
  onAnnounce: (message: string) => void;
  onMove: (stop: Stop, to: number) => void;
  onRemove: (stop: Stop) => void;
  onOpen: (stop: Stop) => void;
  onOptimise: () => void;
}

/** The open day's stops with the legs between them, the empty/outdated hints and the Optimise order button. */
export function DayStopsSection({
  tripId,
  day,
  legs,
  walking,
  canEdit,
  startDate,
  etas,
  etaOutdated,
  zones,
  rows,
  announcement,
  onAnnounce,
  onMove,
  onRemove,
  onOpen,
  onOptimise,
}: Props) {
  const { t } = useTranslation("day");
  return (
    <>
      {day.stops.length === 0 && <p className="day-sheet__hint">{t("sheet.noStops")}</p>}
      {etas.size > 0 && etaOutdated && <p className="day-sheet__hint">{t("sheet.timesOutdated")}</p>}
      <p className="stop-row__live" aria-live="polite" aria-atomic="true" data-testid="stop-live">
        {announcement}
      </p>
      {canEdit && day.stops.filter((s) => !isPinned(s)).length >= 2 && (
        <div className="day-sheet__manage">
          <button type="button" className="day-sheet__secondary" onClick={onOptimise}>
            {t("optimise.action")}
          </button>
        </div>
      )}
      <ul className="day-sheet__stops">
        {day.stops.map((s, i) => (
          <Fragment key={s.id}>
            <StopRow
              stop={s}
              eta={etas.get(s.id)}
              index={i}
              count={day.stops.length}
              rows={rows}
              onAnnounce={onAnnounce}
              overnight={day.overnight_stop_id ? s.id === day.overnight_stop_id : false}
              canEdit={canEdit}
              onMove={(to) => onMove(s, to)}
              onRemove={() => onRemove(s)}
              onOpen={() => onOpen(s)}
            />
            {!walking && i < day.stops.length - 1 && (
              <DriveLegRow leg={legs.find((l) => l.from_stop_id === s.id && l.to_stop_id === day.stops[i + 1].id)} />
            )}
            {walking && i < day.stops.length - 1 && (
              <LegConnector
                tripId={tripId}
                date={dateOfPosition(startDate, day.position)}
                zone={zones?.get(s.place_id) ?? null}
                from={s}
                to={day.stops[i + 1]}
                leg={legs.find((l) => l.from_stop_id === s.id && l.to_stop_id === day.stops[i + 1].id)}
              />
            )}
          </Fragment>
        ))}
      </ul>
    </>
  );
}
