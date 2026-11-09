import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  formatDailyBudget,
  formatDateRange,
  STYLE_LABEL,
  tripQuery,
} from "./api";
import "./trips.css";

/** Shell for a single trip; the map and day view come later. */
export function TripPage({ tripId }: { tripId: string }) {
  const { data, isPending, isError } = useQuery(tripQuery(tripId));
  const dates = data && formatDateRange(data.start_date, data.end_date);
  const budget =
    data &&
    formatDailyBudget(data.daily_budget_minor, data.daily_budget_currency);

  return (
    <section className="trip-page">
      <Link to="/" className="trip-page__back">
        All trips
      </Link>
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
    </section>
  );
}
