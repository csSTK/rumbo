import { Fragment, type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Day, Leg, Lodging, Stay, Stop, StopEta, Trip } from "../api";
import { coversNight, type TransportRow } from "../../bookings/transport";
import { DriveLegRow } from "../day/DriveLegRow";
import { LegConnector } from "../day/LegConnector";
import { OutdoorHint } from "../day/OutdoorHint";
import { PlaceToSleepSection } from "../day/sections/PlaceToSleepSection";
import { StopRow } from "../day/StopRow";
import { dateOfPosition } from "../day/transportDefaults";
import { SunLine } from "../sun/SunLine";
import { transitUrl } from "../today/pickToday";

interface Props {
  tripId: string;
  /** The opened day. */
  day: Day;
  /** All days of the trip in order: the previous day gives last night's lodging and the stop the day starts from. */
  days: Day[];
  legs: Leg[];
  /** City trips walk: connectors with transit links; otherwise drive legs. */
  walking: boolean;
  /** The trip has a vehicle profile; without one uncomputed drive legs show no row. */
  hasVehicle: boolean;
  canEdit: boolean;
  startDate: string | null;
  /** ETA per stop id from the server schedule. */
  etas: Map<string, StopEta>;
  /** Offline, unsynced edits or a cached schedule: shown times may not match. */
  etaOutdated: boolean;
  /** IANA zone per place id (city-trip transit legs). */
  zones: Map<string, string | null> | undefined;
  lodgings: Lodging[];
  /** Transport rows per day id. */
  transport: Map<string, TransportRow[]>;
  trip: Pick<Trip, "start_date" | "destination"> | undefined;
  stays: Pick<Stay, "id" | "place">[] | undefined;
  /** The empty slot under the stops: Add stop, Ideas and Explore nearby (editors; omit for none). */
  slot?: ReactNode;
  /** Brings the day's ideas into view; the Ideas button shows for editors on a day without stops. */
  onIdeas?: () => void;
  onMove: (stop: Stop, to: number) => void;
  onRemove: (stop: Stop) => void;
  onOpen: (stop: Stop) => void;
  /** Opens the lodging picker for tonight's place (editors). */
  onPickLodging: (request: { mode: "add" | "place"; day: Day; lodging?: Lodging }) => void;
}

/**
 * The opened day as a timeline: wake up at last night's lodging, the leg into the first stop, stops with
 * the legs between them, an empty slot to add more, tonight's place to sleep and the sun line.
 */
export function DayTimeline({
  tripId,
  day,
  days,
  legs,
  walking,
  hasVehicle,
  canEdit,
  startDate,
  etas,
  etaOutdated,
  zones,
  lodgings,
  transport,
  trip,
  stays,
  slot,
  onIdeas,
  onMove,
  onRemove,
  onOpen,
  onPickLodging,
}: Props) {
  const { t } = useTranslation("day");
  const rows = useRef<HTMLElement[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const index = days.findIndex((d) => d.id === day.id);
  const previous = index > 0 ? days[index - 1] : null;
  const last = days.slice(0, Math.max(index, 0)).reverse().find((d) => d.stops.length > 0)?.stops.at(-1);
  const wakeAt = previous?.lodging_id ? lodgings.find((l) => l.id === previous.lodging_id) : undefined;
  const bedCovered = previous ? coversNight(transport.get(previous.id) ?? []) : true;
  const first = day.stops[0];
  const date = dateOfPosition(startDate, day.position);
  const legBetween = (from: Stop, to: Stop) => legs.find((l) => l.from_stop_id === from.id && l.to_stop_id === to.id);

  /** The leg into the first stop: from the previous day's last stop, else (city trips) from last night's lodging. */
  const intoFirst = () => {
    if (!first) return null;
    if (last) {
      return walking ? (
        <LegConnector tripId={tripId} date={date} zone={zones?.get(last.place_id) ?? null} from={last} to={first} leg={legBetween(last, first)} />
      ) : (
        <DriveLegRow leg={legBetween(last, first)} hasVehicle={hasVehicle} />
      );
    }
    const url = walking && wakeAt ? transitUrl(wakeAt.place, first.place) : null;
    return url ? (
      <li className="leg-connector" data-testid="leg-connector">
        <span className="leg-connector__actions">
          <a className="leg-connector__transit" href={url} target="_blank" rel="noopener noreferrer" aria-label={t("leg.takeTransitTo", { place: first.place.name })}>
            {t("leg.takeTransit")}
          </a>
        </span>
      </li>
    ) : null;
  };

  const ideas = canEdit && onIdeas !== undefined && day.stops.length === 0;
  const sleeps = canEdit || Boolean(day.lodging_id) || coversNight(transport.get(day.id) ?? []);

  return (
    <div className="day-timeline">
      <p className="stop-row__live" aria-live="polite" aria-atomic="true" data-testid="stop-live">
        {announcement}
      </p>
      {day.stops.length === 0 && <p className="day-sheet__hint">{t("sheet.noStops")}</p>}
      {etas.size > 0 && etaOutdated && <p className="day-sheet__hint">{t("sheet.timesOutdated")}</p>}
      <ul className="day-timeline__list" aria-label={t("timeline.label", { n: index + 1 })}>
        {wakeAt && <li className="day-timeline__point">{t("timeline.wakeUp", { name: wakeAt.place.name })}</li>}
        {previous && !wakeAt && !bedCovered && <li className="day-timeline__point day-timeline__point--hint">{t("timeline.noBed")}</li>}
        {intoFirst()}
        {day.stops.map((s, i) => (
          <Fragment key={s.id}>
            <StopRow
              stop={s}
              eta={etas.get(s.id)}
              index={i}
              count={day.stops.length}
              rows={rows}
              onAnnounce={(m) => setAnnouncement((prev) => (prev === m ? `${m} ` : m))}
              overnight={day.overnight_stop_id ? s.id === day.overnight_stop_id : false}
              canEdit={canEdit}
              onMove={(to) => onMove(s, to)}
              onRemove={() => onRemove(s)}
              onOpen={() => onOpen(s)}
              hint={<OutdoorHint tripId={tripId} dayId={day.id} dayDate={date} stop={s} />}
              tripId={tripId}
              date={date}
            />
            {i < day.stops.length - 1 &&
              (walking ? (
                <LegConnector
                  tripId={tripId}
                  date={date}
                  zone={zones?.get(s.place_id) ?? null}
                  from={s}
                  to={day.stops[i + 1]}
                  leg={legBetween(s, day.stops[i + 1])}
                />
              ) : (
                <DriveLegRow leg={legBetween(s, day.stops[i + 1])} hasVehicle={hasVehicle} />
              ))}
          </Fragment>
        ))}
        {(slot || ideas) && (
          <li className="day-timeline__slot">
            {ideas && (
              <button type="button" className="day-sheet__secondary day-timeline__ideas" onClick={onIdeas}>
                {t("itinerary.ideas")}
              </button>
            )}
            {slot}
          </li>
        )}
        {sleeps && (
          <li className="day-timeline__point day-timeline__sleep">
            <PlaceToSleepSection
              tripId={tripId}
              day={day}
              lodgings={lodgings}
              rows={transport.get(day.id) ?? []}
              canEdit={canEdit}
              walking={walking}
              onPick={onPickLodging}
            />
          </li>
        )}
      </ul>
      <SunLine trip={trip} day={day} stays={stays} />
    </div>
  );
}
