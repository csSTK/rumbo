import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  createTrip,
  STYLE_LABEL,
  tripsQuery,
  VEHICLE_LABEL,
  type TravelStyle,
  type TripCreate,
  type VehicleProfile,
} from "./api";
import "./create-trip-sheet.css";

const STYLES = Object.keys(STYLE_LABEL) as TravelStyle[];
const VEHICLES = Object.keys(VEHICLE_LABEL) as VehicleProfile[];

export function CreateTripSheet({ onClose }: { onClose: () => void }) {
  const client = useQueryClient();
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [style, setStyle] = useState<TravelStyle>("road_trip");
  const [vehicle, setVehicle] = useState<VehicleProfile | "">("");
  const [budget, setBudget] = useState("");
  const [currency, setCurrency] = useState("EUR");
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    titleRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const create = useMutation({
    mutationFn: (body: TripCreate) => createTrip(body),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: tripsQuery.queryKey });
      onClose();
    },
  });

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
      minor = Math.round(amount * 100);
    }
    setProblem(null);
    create.mutate({
      id: crypto.randomUUID(),
      title: trimmed,
      start_date: start || null,
      end_date: end || null,
      travel_style: style,
      vehicle_profile: style === "road_trip" && vehicle ? vehicle : null,
      daily_budget_minor: minor,
      daily_budget_currency:
        minor === null ? null : currency.trim().toUpperCase(),
    });
  }

  const message =
    problem ??
    (create.isError
      ? "Could not create the trip. Check the values and try again."
      : null);

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <form
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-trip-title"
        noValidate
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
      >
        <h2 id="create-trip-title" className="sheet__title">
          New trip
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
              onChange={(e) => setCurrency(e.target.value)}
            />
          </div>
        </div>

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
            disabled={create.isPending}
          >
            Create trip
          </button>
        </div>
      </form>
    </div>
  );
}
