import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { HomePage } from "../home/HomePage";
import { NewTripSheet } from "./NewTripSheet";
import {
  formatDailyBudget,
  formatDateRange,
  STYLE_LABEL,
  type Trip,
} from "./api";
import { useTrips } from "./hooks";
import { InvitationsSection } from "./members/InvitationsSection";
import "./trips.css";

export function TripListPage() {
  const { data, isPending } = useTrips();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();

  return (
    <div className="trips">
      <HomePage />
      <InvitationsSection />
      {isPending && <div aria-busy="true" />}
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
      {creating && (
        <NewTripSheet
          onClose={() => setCreating(false)}
          onCreated={(tripId) => void navigate({ to: "/trips/$tripId", params: { tripId } })}
        />
      )}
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
