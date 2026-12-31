import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { NewTabHint } from "../../shared/ui/NewTabHint";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import { type Day, formatDateRange, type Leg, type Stop, type StopEta, scheduleQuery, STOP_KIND_LABEL, type StopKind } from "./api";
import { useDays, useLegs, useStays, useTrip } from "./hooks";
import { dayName } from "./day/dayName";
import { formatDistance, formatDuration, legsForDay, withPlaceholderLegs } from "./day/stats";
import { useParticipants } from "./day/DayParticipants";
import { OutdoorHint } from "./day/OutdoorHint";
import { etaLabel } from "./day/StopRow";
import { StopHours } from "./hours/StopHours";
import { meQuery } from "../auth/api";
import { useBookings } from "../bookings/hooks";
import { isMine, useMineFilter, useMyId } from "../bookings/mine";
import { isTransport, isTravelDay, transportForDay } from "../bookings/transport";
import { useTransportPlaces } from "./day/useTransport";
import { type Arrival, localClock, mapsUrl, nextStopIndex, pickToday, transitUrl } from "./today/pickToday";
import { PreTrip } from "./today/PreTrip";
import { TodayTransit } from "./today/TodayTransit";
import { TodaySections } from "./today/TodaySections";
import { SunLine } from "./sun/SunLine";
import { HolidayBadge } from "../holidays/HolidayBadge";
import { usePlaceZones } from "./today/usePlaceZones";
import { useNow } from "./today/useNow";
import { useAutoRecomputeLegs } from "./useAutoRecomputeLegs";
import { useRoutingUnavailable } from "./routingStatus";
import { useRetryLegs } from "./useRetryLegs";
import { useDesktopLayout } from "../../shared/styles/layout";
import "./today/today.css";
import { TripBackBar } from "./TripBackBar";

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
    // A departure earlier than the arrival ends the next day, so the stop stays current past midnight.
    next_day: Boolean(stop.planned_departure && stop.planned_arrival && stop.planned_departure < stop.planned_arrival),
  };
}

/** Who joins today (group trips only), and a hint when I skip the day. */
function TodayParticipants({ tripId, dayId }: { tripId: string; dayId: string }) {
  const { t } = useTranslation("today");
  const me = useQuery(meQuery).data?.id;
  const participants = useParticipants(tripId, dayId);
  if (!participants) return null;
  const joining = participants.filter((p) => p.joining);
  const skipping = participants.some((p) => p.userId === me && !p.joining);
  return (
    <div className="today__participants">
      <p className="today__stay">
        {joining.length > 0
          ? t("participants.joining", { names: joining.map((p) => p.name).join(", ") })
          : t("participants.nobody")}
      </p>
      {skipping && <p className="today__skip">{t("participants.skipping")}</p>}
    </div>
  );
}

function Empty({ title, text, tripId }: { title: string; text: string; tripId: string }) {
  const { t } = useTranslation("today");
  return (
    <div className="today__empty">
      <h2 className="today__empty-title">{title}</h2>
      <p className="today__empty-text">{text}</p>
      <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="today__button">
        {t("seeOverview")}
      </Link>
    </div>
  );
}

function NextLeg({
  tripId, leg, stop, from, walking, now, zone, routingUnavailable, canRetry,
}: { routingUnavailable: boolean; canRetry: boolean; tripId: string; leg: Leg | undefined; stop: Stop; from: Stop | undefined; walking: boolean; now: Date; zone: string | null }) {
  const { t } = useTranslation("today");
  const url = mapsUrl(stop.place.latitude, stop.place.longitude);
  const transit = walking ? transitUrl(from?.place, stop.place) : null;
  const known = leg?.status === "computed" && leg.duration_s !== null;
  const online = useOnlineStatus();
  const retry = useRetryLegs(tripId);
  return (
    <section className="today__next" aria-label={t("nextLeg")}>
      <p className="today__eyebrow">{t("next")}</p>
      <h2 className="today__next-title">{stop.place.name}</h2>
      <p className="today__next-meta">
        {known
          ? [formatDuration(leg.duration_s as number), leg.distance_m !== null ? formatDistance(leg.distance_m) : null]
              .filter(Boolean)
              .join(" · ")
          : t(routingUnavailable ? "routingUnavailable" : walking ? "timeMissingWalking" : "timeMissingDriving")}
      </p>
      {!known && routingUnavailable && canRetry && (
        <button type="button" className="today__button" disabled={retry.isPending || !online} onClick={() => retry.mutate()}>
          {t("retry")}
        </button>
      )}
      {url && (
        <a className="today__button today__button--primary" href={url} target="_blank" rel="noopener noreferrer">
          {t("openMaps")}
          <NewTabHint />
        </a>
      )}
      {transit && (
        <a className="today__button" href={transit} target="_blank" rel="noopener noreferrer">
          {t("takeTransit")}
          <NewTabHint />
        </a>
      )}
      {walking && from && <TodayTransit key={`${from.id}:${stop.id}`} tripId={tripId} from={from} to={stop} now={now} zone={from.place.timezone ?? zone} />}
    </section>
  );
}

/** Today on the trip: the day's stops with ETAs and the next leg. Reads the local store only; computed ETAs are a bonus when cached. */
export function TodayPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation("today");
  const { t: tTrips } = useTranslation("trips");
  const { t: tDay } = useTranslation("day");
  const desktop = useDesktopLayout();
  const layout = desktop ? "desktop" : "phone";
  const { data: trip, isPending, missing } = useTrip(tripId);
  const days = useDays(tripId);
  const syncedLegs = useLegs(tripId);
  const zones = usePlaceZones(days);
  const now = useNow();
  const online = useOnlineStatus();

  const bookings = useBookings(tripId);
  const places = useTransportPlaces();
  const me = useMyId();
  const [mine] = useMineFilter(tripId);
  // Arrivals of my transport (Mine respected) switch Today to the arrival zone once they happened.
  const arrivals = useMemo(() => {
    const out: Arrival[] = [];
    if (!bookings || !places || (mine && me === undefined)) return out;
    for (const b of bookings) {
      if (!isTransport(b) || !b.ends_at || !b.end_place_id || (mine && me && !isMine(b, me))) continue;
      const zone = places.get(b.end_place_id)?.timezone;
      const at = new Date(b.ends_at);
      if (zone && !Number.isNaN(at.getTime())) out.push({ at, zone });
    }
    return out;
  }, [bookings, places, mine, me]);
  const pick = useMemo(
    () => (trip && days && zones ? pickToday(trip, days, now, zones, arrivals) : null),
    [trip, days, zones, now, arrivals],
  );
  const day: Day | null = pick?.status === "today" ? pick.day : null;
  const stays = useStays(tripId);
  const stay = day ? stays?.find((s) => s.id === day.stay_id) : undefined;
  const nightIndex = stay && day ? stay.days.findIndex((d) => d.id === day.id) : -1;
  const stayLine = stay && nightIndex >= 0 ? t("stay", { place: stay.place.name, n: nightIndex + 1, total: stay.nights }) : null;
  const travelDay = useMemo(
    () => !!(day && bookings && places && trip && isTravelDay(day, transportForDay(bookings, places, trip, day))),
    [day, bookings, places, trip],
  );
  const schedule = useQuery({ ...scheduleQuery(tripId, day?.id ?? ""), enabled: day !== null });
  const computed = new Map(schedule.data?.stops.map((e) => [e.stop_id, e]));

  const legs = useMemo(
    () => (days && syncedLegs ? withPlaceholderLegs(days, syncedLegs, trip?.vehicle_profile != null || trip?.travel_style === "city_trip", trip?.travel_style === "city_trip") : []),
    [days, syncedLegs, trip?.vehicle_profile, trip?.travel_style],
  );

  // Like the plan view: fill unrouted legs without user action and learn when the provider is down.
  useAutoRecomputeLegs(
    tripId,
    legs.filter((l) => l.status === "uncomputed").length,
    online && trip?.id === tripId && trip.role !== "viewer",
  );
  const routingUnavailable = useRoutingUnavailable(tripId);

  // The desktop rail's Plan link replaces the back link.
  const back = desktop ? null : (
    <TripBackBar>
      <Link to="/trips/$tripId" params={{ tripId }} search={day ? { overview: true, day: day.id } : { overview: true }} className="today__back">
        {t("back")}
      </Link>
    </TripBackBar>
  );

  if (missing) {
    return (
      <section className="today" data-layout={layout}>
        {back}
        <p role="alert" className="trips__notice">{t("loadFailed")}</p>
      </section>
    );
  }
  if (isPending || !trip || !pick) {
    return (
      <section className="today" data-layout={layout}>
        {back}
        <div aria-busy="true" />
      </section>
    );
  }

  let body: React.ReactNode;
  if (pick.status === "no-dates") {
    body = <Empty tripId={tripId} title={t("noDates.title")} text={t("noDates.text")} />;
  } else if (pick.status === "before") {
    body = (
      <>
        <Empty
          tripId={tripId}
          title={t("before.title")}
          text={t("before.text", { count: pick.daysUntil })}
        />
        <PreTrip trip={trip} days={days ?? []} />
      </>
    );
  } else if (pick.status === "after") {
    body = <Empty tripId={tripId} title={t("after.title")} text={t("after.text")} />;
  } else if (!pick.day || pick.day.stops.length === 0) {
    body = (
      <>
        <h2 className="today__day">{dayName(tDay, pick.day?.title, pick.dayIndex + 1)}</h2>
        <HolidayBadge tripId={tripId} dayId={pick.day?.id ?? null} />
        <Empty tripId={tripId} title={t("empty.title")} text={t("empty.text")} />
        <TodaySections tripId={tripId} day={pick.day} date={pick.date} timeZone={pick.timeZone} />
      </>
    );
  } else {
    const stops = pick.day.stops;
    const dayId = pick.day.id;
    const etas = stops.map((s) => etaFor(s, computed.get(s.id)));
    const nowMinutes = localClock(now, pick.timeZone);
    const next = nextStopIndex(etas, nowMinutes);
    const allStops = (days ?? []).flatMap((d) => d.stops);
    const legByTo = new Map(legsForDay(days ?? [], pick.day, legs).map((l) => [l.to_stop_id, l]));
    body = (
      <>
        <h2 className="today__day">
          {dayName(tDay, pick.day.title, pick.dayIndex + 1)}
          <span className="today__date">{formatDateRange(pick.date, null)}</span>
        </h2>
        <HolidayBadge tripId={tripId} dayId={pick.day.id} />
        {next === null ? (
          <p className="today__done">{t("allDone")}</p>
        ) : (
          <NextLeg
            routingUnavailable={routingUnavailable}
            canRetry={trip.role !== "viewer"}
            tripId={tripId}
            now={now}
            zone={pick.timeZone}
            leg={legByTo.get(stops[next].id)}
            stop={stops[next]}
            from={allStops[allStops.findIndex((s) => s.id === stops[next].id) - 1]}
            walking={trip?.travel_style === "city_trip"}
          />
        )}
        <ol className="today__stops" aria-label={t("stops")}>
          {stops.map((s, i) => (
            <li key={s.id} className="today__stop" data-next={i === next ? "" : undefined} data-done={next === null || i < next ? "" : undefined}>
              <span className="today__stop-index">
                {next === null || i < next ? (
                  <>
                    <svg className="today__stop-check" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    <span className="visually-hidden">{t("stopDone")}</span>
                  </>
                ) : (
                  i + 1
                )}
              </span>
              <div className="today__stop-body">
                <span className="today__stop-name">{s.place.name}</span>
                <span className="today__stop-meta">{STOP_KIND_LABEL[s.kind as StopKind] ?? s.kind}</span>
                <OutdoorHint tripId={tripId} dayId={dayId} dayDate={pick.date} today={pick.date} stop={s} />
                {etaLabel(etas[i]) && <span className="today__stop-eta">{etaLabel(etas[i])}</span>}
                <StopHours tripId={tripId} name={s.place.name} rule={s.place.opening_hours} date={pick.date} />
              </div>
            </li>
          ))}
        </ol>
        <TodaySections tripId={tripId} day={pick.day} date={pick.date} timeZone={pick.timeZone} />
      </>
    );
  }

  return (
    <section className="today" data-layout={layout}>
      {back}
      {/* Desktop: the shared panel header already shows the trip title. */}
      <h1 className="today__title">{desktop ? tTrips("page.today") : trip.title}</h1>
      {stayLine && <p className="today__stay">{stayLine}</p>}
      {travelDay && <p className="today__stay">{t("travelDay")}</p>}
      <SunLine trip={trip} day={day} stays={stays} />
      {day && <TodayParticipants tripId={tripId} dayId={day.id} />}
      {body}
    </section>
  );
}
