import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import { type Day, formatDateRange, type Leg, type Stop, type StopEta, scheduleQuery, STOP_KIND_LABEL, type StopKind } from "./api";
import { useDays, useLegs, useStays, useTrip } from "./hooks";
import { formatDistance, formatDuration, legsForDay, withPlaceholderLegs } from "./day/stats";
import { etaLabel } from "./day/StopRow";
import { localClock, mapsUrl, nextStopIndex, pickToday } from "./today/pickToday";
import { TodaySections } from "./today/TodaySections";
import { usePlaceZones } from "./today/usePlaceZones";
import { useNow } from "./today/useNow";
import "./today/today.css";

/** The computed ETA when the server's schedule is cached; else the stop's own planned times (local store). */
function etaFor(stop: Stop, computed: StopEta | undefined): StopEta {
  if (computed) return computed;
  return {
    stop_id: stop.id,
    arrival: stop.planned_arrival,
    departure: stop.planned_departure,
    arrival_fixed: true,
    departure_fixed: true,
    duration_minutes: stop.duration_minutes ?? 0,
    duration_is_default: stop.duration_minutes === null,
    unknown: false,
    next_day: false,
  };
}

function Empty({ title, text, tripId }: { title: string; text: string; tripId: string }) {
  return (
    <div className="today__empty">
      <h2 className="today__empty-title">{title}</h2>
      <p className="today__empty-text">{text}</p>
      <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="today__button">
        See trip overview
      </Link>
    </div>
  );
}

function NextLeg({ leg, stop, walking }: { leg: Leg | undefined; stop: Stop; walking: boolean }) {
  const url = mapsUrl(stop.place.latitude, stop.place.longitude);
  const known = leg?.status === "computed" && leg.duration_s !== null;
  return (
    <section className="today__next" aria-label="Next leg">
      <p className="today__eyebrow">Next</p>
      <h2 className="today__next-title">{stop.place.name}</h2>
      <p className="today__next-meta">
        {known
          ? [formatDuration(leg.duration_s as number), leg.distance_m !== null ? formatDistance(leg.distance_m) : null]
              .filter(Boolean)
              .join(" · ")
          : `${walking ? "Walking" : "Drive"} time not available yet`}
      </p>
      {url && (
        <a className="today__button today__button--primary" href={url} target="_blank" rel="noopener noreferrer">
          Open in maps
        </a>
      )}
    </section>
  );
}

/** Today on the trip: the day's stops with ETAs and the next leg. Reads the local store only; computed ETAs are a bonus when cached. */
export function TodayPage({ tripId }: { tripId: string }) {
  const { data: trip, isPending, missing } = useTrip(tripId);
  const days = useDays(tripId);
  const syncedLegs = useLegs(tripId);
  const zones = usePlaceZones(days);
  const now = useNow();
  const online = useOnlineStatus();

  const pick = useMemo(
    () => (trip && days && zones ? pickToday(trip, days, now, zones) : null),
    [trip, days, zones, now],
  );
  const day: Day | null = pick?.status === "today" ? pick.day : null;
  const stays = useStays(tripId);
  const stay = day ? stays?.find((s) => s.id === day.stay_id) : undefined;
  const nightIndex = stay && day ? stay.days.findIndex((d) => d.id === day.id) : -1;
  const stayLine = stay && nightIndex >= 0 ? `${stay.place.name} · Night ${nightIndex + 1} of ${stay.nights}` : null;
  const schedule = useQuery({ ...scheduleQuery(tripId, day?.id ?? ""), enabled: online && day !== null });
  const computed = new Map(schedule.data?.stops.map((e) => [e.stop_id, e]));

  const legs = useMemo(
    () => (days && syncedLegs ? withPlaceholderLegs(days, syncedLegs, trip?.vehicle_profile != null || trip?.travel_style === "city_trip") : []),
    [days, syncedLegs, trip?.vehicle_profile, trip?.travel_style],
  );

  const back = (
    <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="today__back">
      Trip overview
    </Link>
  );

  if (missing) {
    return (
      <section className="today">
        {back}
        <p role="alert" className="trips__notice">Could not load this trip.</p>
      </section>
    );
  }
  if (isPending || !trip || !pick) {
    return (
      <section className="today">
        {back}
        <div aria-busy="true" />
      </section>
    );
  }

  let body: React.ReactNode;
  if (pick.status === "no-dates") {
    body = <Empty tripId={tripId} title="No dates yet" text="Add trip dates to see what is on today." />;
  } else if (pick.status === "before") {
    const n = pick.daysUntil;
    body = (
      <Empty
        tripId={tripId}
        title="Not started yet"
        text={`Your trip starts in ${n} ${n === 1 ? "day" : "days"}. Today shows up here once you are on the road.`}
      />
    );
  } else if (pick.status === "after") {
    body = <Empty tripId={tripId} title="Welcome home" text="This trip is over. Open the overview to look back on it." />;
  } else if (!pick.day || pick.day.stops.length === 0) {
    body = (
      <>
        <h2 className="today__day">Day {pick.dayIndex + 1}</h2>
        <Empty tripId={tripId} title="Nothing planned for today" text="Add stops to this day in the trip overview." />
        <TodaySections tripId={tripId} day={pick.day} date={pick.date} timeZone={pick.timeZone} />
      </>
    );
  } else {
    const stops = pick.day.stops;
    const etas = stops.map((s) => etaFor(s, computed.get(s.id)));
    const nowMinutes = localClock(now, pick.timeZone);
    const next = nextStopIndex(etas, nowMinutes);
    const legByTo = new Map(legsForDay(days ?? [], pick.day, legs).map((l) => [l.to_stop_id, l]));
    body = (
      <>
        <h2 className="today__day">
          Day {pick.dayIndex + 1}
          <span className="today__date">{formatDateRange(pick.date, null)}</span>
        </h2>
        {next === null ? (
          <p className="today__done">All done for today.</p>
        ) : (
          <NextLeg leg={legByTo.get(stops[next].id)} stop={stops[next]} walking={trip?.travel_style === "city_trip"} />
        )}
        <ol className="today__stops" aria-label="Today's stops">
          {stops.map((s, i) => (
            <li key={s.id} className="today__stop" data-next={i === next ? "" : undefined} data-done={next === null || i < next ? "" : undefined}>
              <span className="today__stop-index">{i + 1}</span>
              <span className="today__stop-body">
                <span className="today__stop-name">{s.place.name}</span>
                <span className="today__stop-meta">{STOP_KIND_LABEL[s.kind as StopKind] ?? s.kind}</span>
                {etaLabel(etas[i]) && <span className="today__stop-eta">{etaLabel(etas[i])}</span>}
              </span>
            </li>
          ))}
        </ol>
        <TodaySections tripId={tripId} day={pick.day} date={pick.date} timeZone={pick.timeZone} />
      </>
    );
  }

  return (
    <section className="today">
      {back}
      <h1 className="today__title">{trip.title}</h1>
      {stayLine && <p className="today__stay">{stayLine}</p>}
      {body}
    </section>
  );
}
