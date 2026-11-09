import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useMemo, useState } from "react";
import type { MapMarker } from "../map/TripMap";
import {
  type Day,
  daysQuery,
  formatDailyBudget,
  formatDateRange,
  STYLE_LABEL,
  tripQuery,
} from "./api";
import "./trips.css";

// MapLibre is large; load it only on trip pages.
const TripMap = lazy(() => import("../map/TripMap"));

/** Markers for one day, or the whole trip when `day` is null. Destination = overnight or last stop. */
function markersFor(days: Day[], day: Day | null): MapMarker[] {
  const shown = day ? [day] : days;
  const markers = shown.flatMap((d, i) =>
    d.stops.map((s, j): MapMarker => {
      const last = j === d.stops.length - 1;
      const destination = day
        ? d.overnight_stop_id
          ? s.id === d.overnight_stop_id
          : last
        : i === shown.length - 1 && last;
      return {
        id: s.id,
        name: s.place.name,
        lngLat: [s.place.longitude, s.place.latitude],
        destination,
      };
    }),
  );
  return markers;
}

/** Trip page: full-bleed map with the trip header floating above; the day view comes later. */
export function TripPage({ tripId }: { tripId: string }) {
  const { data, isPending, isError } = useQuery(tripQuery(tripId));
  const days = useQuery(daysQuery(tripId));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const dayList = days.data;
  const selected = dayList?.find((d) => d.id === selectedId) ?? null;
  const markers = useMemo(
    () => (dayList ? markersFor(dayList, selected) : []),
    [dayList, selected],
  );
  const dates = data && formatDateRange(data.start_date, data.end_date);
  const budget =
    data &&
    formatDailyBudget(data.daily_budget_minor, data.daily_budget_currency);

  return (
    <section className="trip-page">
      <Suspense fallback={null}>
        <TripMap markers={markers} />
      </Suspense>
      <div className="trip-page__header">
        <div className="trip-page__nav">
          <Link to="/" className="trip-page__back">
            All trips
          </Link>
          <Link
            to="/trips/$tripId/members"
            params={{ tripId }}
            className="trip-page__back"
          >
            Members
          </Link>
        </div>
        {isPending && <div aria-busy="true" />}
        {isError && (
          <p role="alert" className="trips__notice">
            Could not load this trip.
          </p>
        )}
        {data && (
          <>
            <h1 className="trip-page__title">{data.title}</h1>
            <p className="trip-page__meta">
              {[dates, STYLE_LABEL[data.travel_style], budget]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </>
        )}
      </div>
      {dayList && dayList.length > 0 && (
        <div className="trip-page__days" role="group" aria-label="Days">
          <button
            type="button"
            className="trip-page__pill"
            aria-pressed={selected === null}
            onClick={() => setSelectedId(null)}
          >
            Trip
          </button>
          {dayList.map((d, i) => (
            <button
              key={d.id}
              type="button"
              className="trip-page__pill"
              aria-pressed={selected?.id === d.id}
              onClick={() => setSelectedId(d.id)}
            >
              Day {i + 1}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
