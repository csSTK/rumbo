import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { HomePage } from "../home/HomePage";
import { CreateTripSheet } from "./CreateTripSheet";
import {
  formatDailyBudget,
  formatDateRange,
  STYLE_LABEL,
  tripsQuery,
  type Trip,
} from "./api";
import "./trips.css";

export function TripListPage() {
  const { data, isPending, isError } = useQuery(tripsQuery);
  const [creating, setCreating] = useState(false);

  return (
    <div className="trips">
      <HomePage />
      {isPending && <div aria-busy="true" />}
      {isError && (
        <p role="alert" className="trips__notice">
          Could not load your trips.
        </p>
      )}
      {data && data.length === 0 && (
        <div className="trips__empty">
          <h2 className="trips__empty-title">No trips yet</h2>
          <p className="trips__empty-text">
            Create your first trip to start planning.
          </p>
        </div>
      )}
      {data && data.length > 0 && (
        <ul className="trips__list">
          {data.map((trip) => (
            <li key={trip.id}>
              <TripCard trip={trip} />
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="trips__new"
        onClick={() => setCreating(true)}
      >
        New trip
      </button>
      {creating && <CreateTripSheet onClose={() => setCreating(false)} />}
    </div>
  );
}

function TripCard({ trip }: { trip: Trip }) {
  const dates = formatDateRange(trip.start_date, trip.end_date);
  const budget = formatDailyBudget(
    trip.daily_budget_minor,
    trip.daily_budget_currency,
  );
  return (
    <Link
      to="/trips/$tripId"
      params={{ tripId: trip.id }}
      className="trip-card"
    >
      <span className="trip-card__title">{trip.title}</span>
      {dates && <span className="trip-card__meta">{dates}</span>}
      <span className="trip-card__chips">
        <span className="trip-card__chip">
          {STYLE_LABEL[trip.travel_style]}
        </span>
        {budget && <span className="trip-card__chip">{budget}</span>}
      </span>
    </Link>
  );
}
