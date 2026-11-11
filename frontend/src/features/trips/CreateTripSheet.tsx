import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { meQuery } from "../auth/api";
import { fromMinor, toMinor } from "../../shared/money";
import { db } from "../../shared/offline/db";
import { useDialogFocus } from "../../shared/ui/useDialogFocus";
import {
  STYLE_LABEL,
  VEHICLE_LABEL,
  type TravelStyle,
  type Trip,
  type TripCreate,
  type TripPatch,
  type VehicleProfile,
} from "./api";
import { writeCreateTrip, writePatchTrip } from "./local";
import "./create-trip-sheet.css";

const STYLES = Object.keys(STYLE_LABEL) as TravelStyle[];
const VEHICLES = Object.keys(VEHICLE_LABEL) as VehicleProfile[];

/** The trip form: creates a trip, or with `trip` edits it (only changed fields are saved). */
export function CreateTripSheet({
  onClose,
  trip,
}: {
  onClose: () => void;
  trip?: Trip;
}) {
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(trip?.title ?? "");
  const [start, setStart] = useState(trip?.start_date ?? "");
  const [end, setEnd] = useState(trip?.end_date ?? "");
  const [style, setStyle] = useState<TravelStyle>(trip?.travel_style ?? "road_trip");
  const [vehicle, setVehicle] = useState<VehicleProfile | "">(trip?.vehicle_profile ?? "");
  const [budget, setBudget] = useState(
    trip?.daily_budget_minor != null && trip.daily_budget_currency
      ? String(fromMinor(trip.daily_budget_minor, trip.daily_budget_currency))
      : "",
  );
  // Until the user types a currency, the field follows the trip's currency or the user's home
  // currency (EUR while the user is not loaded), so a late-arriving user never overwrites input.
  const home = useQuery(meQuery).data?.home_currency;
  const [typedCurrency, setTypedCurrency] = useState<string | null>(null);
  const currency = typedCurrency ?? trip?.daily_budget_currency ?? home ?? "EUR";
  const [problem, setProblem] = useState<string | null>(null);

  const dialogRef = useRef<HTMLFormElement>(null);
  useDialogFocus(dialogRef, { onClose, initialFocus: titleRef });

  const [failed, setFailed] = useState(false);

  /** Saved on this device first; the sync engine sends it when there is a connection. */
  function create(body: TripCreate) {
    writeCreateTrip(db, body).then(onClose, () => setFailed(true));
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return setProblem("Give your trip a title.");
    if (start && end && end < start)
      return setProblem("The end date must not be before the start date.");
    let minor: number | null = null;
    if (budget.trim()) {
      const amount = Number(budget.replace(",", "."));
      if (!Number.isFinite(amount) || amount < 0)
        return setProblem("Enter a valid daily budget.");
      if (!/^[A-Za-z]{3}$/.test(currency.trim()))
        return setProblem("Use a 3-letter currency code.");
      minor = toMinor(amount, currency);
    }
    setProblem(null);
    const fields = {
      title: trimmed,
      start_date: start || null,
      end_date: end || null,
      travel_style: style,
      vehicle_profile: style === "road_trip" && vehicle ? vehicle : null,
      daily_budget_minor: minor,
      daily_budget_currency:
        minor === null ? null : currency.trim().toUpperCase(),
    };
    if (!trip) return create({ id: crypto.randomUUID(), ...fields });
    const changed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value !== trip[key as keyof Trip]) changed[key] = value;
    }
    if (Object.keys(changed).length === 0) return onClose();
    writePatchTrip(db, trip.id, changed as TripPatch).then(onClose, () => setFailed(true));
  }

  const message =
    problem ??
    (failed ? "Could not save the trip on this device. Try again." : null);

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <form
        ref={dialogRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-trip-title"
        noValidate
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
      >
        <h2 id="create-trip-title" className="sheet__title">
          {trip ? "Edit trip" : "New trip"}
        </h2>

        <label className="sheet__label" htmlFor="trip-title">
          Title
        </label>
        <input
          ref={titleRef}
          id="trip-title"
          className="sheet__input"
          type="text"
          maxLength={200}
          autoComplete="off"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />

        <div className="sheet__row">
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="trip-start">
              Start date
            </label>
            <input
              id="trip-start"
              className="sheet__input"
              type="date"
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          </div>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="trip-end">
              End date
            </label>
            <input
              id="trip-end"
              className="sheet__input"
              type="date"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
            />
          </div>
        </div>

        <fieldset className="sheet__segments">
          <legend className="sheet__label">Travel style</legend>
          {STYLES.map((s) => (
            <label key={s} className="sheet__segment">
              <input
                type="radio"
                name="travel-style"
                className="sheet__radio"
                value={s}
                checked={style === s}
                onChange={() => setStyle(s)}
              />
              <span className="sheet__segment-label">{STYLE_LABEL[s]}</span>
            </label>
          ))}
        </fieldset>

        {style === "road_trip" && (
          <>
            <label className="sheet__label" htmlFor="trip-vehicle">
              Vehicle
            </label>
            <select
              id="trip-vehicle"
              className="sheet__input"
              value={vehicle}
              onChange={(e) =>
                setVehicle(e.target.value as VehicleProfile | "")
              }
            >
              <option value="">Not set</option>
              {VEHICLES.map((v) => (
                <option key={v} value={v}>
                  {VEHICLE_LABEL[v]}
                </option>
              ))}
            </select>
          </>
        )}

        <div className="sheet__row">
          <div className="sheet__field sheet__field--grow">
            <label className="sheet__label" htmlFor="trip-budget">
              Daily budget
            </label>
            <input
              id="trip-budget"
              className="sheet__input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            />
          </div>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="trip-currency">
              Currency
            </label>
            <input
              id="trip-currency"
              className="sheet__input sheet__input--code"
              type="text"
              maxLength={3}
              autoCapitalize="characters"
              autoComplete="off"
              value={currency}
              onChange={(e) => setTypedCurrency(e.target.value)}
            />
          </div>
        </div>

        {trip && vehicle !== (trip.vehicle_profile ?? "") && (
          <p className="sheet__text">
            Changing the vehicle recalculates the routes of this trip.
          </p>
        )}

        {message && (
          <p role="alert" className="sheet__notice">
            {message}
          </p>
        )}

        <div className="sheet__actions">
          <button
            type="button"
            className="sheet__button sheet__button--quiet"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="sheet__button"
          >
            {trip ? "Save" : "Create trip"}
          </button>
        </div>
      </form>
    </div>
  );
}
