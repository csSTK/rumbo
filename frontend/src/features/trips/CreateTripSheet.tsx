import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { meQuery } from "../auth/api";
import { fromMinor, toMinor } from "../../shared/money";
import { ApiError } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import { Sheet } from "../../shared/ui/Sheet";
import {
  placeSearchQuery,
  STYLE_LABEL,
  VEHICLE_LABEL,
  type PlaceResult,
  type TravelStyle,
  type Trip,
  type TripPatch,
  type VehicleProfile,
} from "./api";
import { OriginField, originUnresolved, type OriginValue } from "./OriginField";
import { exceedsDayCap, MAX_GENERATED_DAYS, writePatchTripWithDestination } from "./local";
import "./create-trip-sheet.css";

const STYLES = Object.keys(STYLE_LABEL) as TravelStyle[];
const VEHICLES = Object.keys(VEHICLE_LABEL) as VehicleProfile[];

/** The camper dimension fields: trip key, label/error keys, allowed range and decimals (as the server). */
const DIMENSIONS = [
  { key: "vehicle_height_m", label: "edit.heightLabel", error: "edit.heightInvalid", min: 1.5, max: 4.5, places: 2 },
  { key: "vehicle_width_m", label: "edit.widthLabel", error: "edit.widthInvalid", min: 1.5, max: 3, places: 2 },
  { key: "vehicle_length_m", label: "edit.lengthLabel", error: "edit.lengthInvalid", min: 2.5, max: 20, places: 2 },
  { key: "vehicle_weight_t", label: "edit.weightLabel", error: "edit.weightInvalid", min: 0.5, max: 40, places: 1 },
] as const;
type DimensionKey = (typeof DIMENSIONS)[number]["key"];

/** Empty -> null (not set), a number (decimal point or comma) in range -> rounded value, else NaN. */
function parseDimension(text: string, d: (typeof DIMENSIONS)[number]): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^\d+([.,]\d+)?$/.test(trimmed)) return NaN;
  const value = Number(trimmed.replace(",", "."));
  if (value < d.min || value > d.max) return NaN;
  const factor = 10 ** d.places;
  return Math.round(value * factor) / factor;
}

/** The edit-trip form (only changed fields are saved). New trips use NewTripSheet. */
export function CreateTripSheet({
  onClose,
  trip,
}: {
  onClose: () => void;
  trip: Trip;
}) {
  const { t, i18n } = useTranslation("trips");
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(trip.title ?? "");
  const [start, setStart] = useState(trip.start_date ?? "");
  const [end, setEnd] = useState(trip.end_date ?? "");
  const [style, setStyle] = useState<TravelStyle>(trip.travel_style ?? "road_trip");
  const [vehicle, setVehicle] = useState<VehicleProfile | "">(trip.vehicle_profile ?? "");
  const [dims, setDims] = useState<Record<DimensionKey, string>>(() => {
    const comma = i18n.language.startsWith("de");
    const text = (n: number | null | undefined) => (n == null ? "" : comma ? String(n).replace(".", ",") : String(n));
    return {
      vehicle_height_m: text(trip.vehicle_height_m),
      vehicle_width_m: text(trip.vehicle_width_m),
      vehicle_length_m: text(trip.vehicle_length_m),
      vehicle_weight_t: text(trip.vehicle_weight_t),
    };
  });
  const [budget, setBudget] = useState(
    trip.daily_budget_minor != null && trip.daily_budget_currency
      ? String(fromMinor(trip.daily_budget_minor, trip.daily_budget_currency))
      : "",
  );
  // Until the user types a currency, the field follows the trip's currency or the user's home
  // currency (EUR while the user is not loaded), so a late-arriving user never overwrites input.
  const home = useQuery(meQuery).data?.home_currency;
  const [typedCurrency, setTypedCurrency] = useState<string | null>(null);
  const currency = typedCurrency ?? trip.daily_budget_currency ?? home ?? "EUR";
  const [problem, setProblem] = useState<string | null>(null);

  // Destination: the id to save (null clears it), the picked search result (cached on save) and the
  // text in the search box. Editing the text drops the id until a result is picked again.
  const online = useOnlineStatus();
  const destId = useId();
  const [destPlaceId, setDestPlaceId] = useState<string | null>(trip.destination_place_id);
  const [destPlace, setDestPlace] = useState<PlaceResult | null>(null);
  const [destText, setDestText] = useState(trip.destination?.name ?? "");
  const [destQ, setDestQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDestQ(destText.trim()), 250);
    return () => clearTimeout(t);
  }, [destText]);
  const searching = online && !destPlaceId && destQ.length >= 2;
  const destResults = useQuery({ ...placeSearchQuery(destQ, null), enabled: searching });
  const destError =
    searching && destResults.isError
      ? destResults.error instanceof ApiError && destResults.error.status === 503
        ? t("edit.searchNotConfigured")
        : t("form.searchFailed")
      : null;

  const [origin, setOrigin] = useState<OriginValue>({
    id: trip.origin_place_id,
    place: null,
    text: trip.origin?.name ?? "",
  });
  const [failed, setFailed] = useState(false);
  const [dimError, setDimError] = useState<DimensionKey | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const showDims = style === "road_trip" && vehicle === "camper";
  const dimChanged =
    showDims &&
    DIMENSIONS.some((d) => {
      const parsed = parseDimension(dims[d.key], d);
      return !Number.isNaN(parsed) && parsed !== (trip[d.key] ?? null);
    });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return setProblem(t("edit.titleRequired"));
    if (start && end && end < start)
      return setProblem(t("form.endBeforeStart"));
    let minor: number | null = null;
    if (budget.trim()) {
      const amount = Number(budget.replace(",", "."));
      if (!Number.isFinite(amount) || amount < 0)
        return setProblem(t("edit.budgetInvalid"));
      if (!/^[A-Za-z]{3}$/.test(currency.trim()))
        return setProblem(t("edit.currencyInvalid"));
      minor = toMinor(amount, currency);
    }
    const dimValues: Partial<Record<DimensionKey, number | null>> = {};
    if (showDims) {
      for (const d of DIMENSIONS) {
        const parsed = parseDimension(dims[d.key], d);
        if (Number.isNaN(parsed)) {
          setProblem(null);
          setDimError(d.key);
          formRef.current?.querySelector<HTMLInputElement>(`#trip-${d.key}`)?.focus();
          return;
        }
        dimValues[d.key] = parsed;
      }
    }
    if (destText.trim() && !destPlaceId) return setProblem(t("edit.pickPlace"));
    if (originUnresolved(origin)) return setProblem(t("origin.pickPlace"));
    setProblem(null);
    setDimError(null);
    const fields = {
      destination_place_id: destPlaceId,
      origin_place_id: origin.id,
      title: trimmed,
      start_date: start || null,
      end_date: end || null,
      travel_style: style,
      vehicle_profile: style === "road_trip" && vehicle ? vehicle : null,
      daily_budget_minor: minor,
      daily_budget_currency:
        minor === null ? null : currency.trim().toUpperCase(),
      ...dimValues,
    };
    const changed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value !== (trip[key as keyof Trip] ?? null)) changed[key] = value;
    }
    if (Object.keys(changed).length === 0) return onClose();
    writePatchTripWithDestination(db, trip.id, changed as TripPatch, destPlace, origin.place).then(
      onClose, () => setFailed(true));
  }

  const message =
    problem ??
    (failed ? t("form.saveFailed") : null);

  return (
    <Sheet label={t("edit.title")} onClose={onClose} initialFocus={titleRef}>
      <form ref={formRef} className="sheet__form" noValidate onSubmit={onSubmit}>
        <h2 className="sheet__title">
          {t("edit.title")}
        </h2>

        <label className="sheet__label" htmlFor="trip-title">
          {t("edit.fieldTitle")}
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

        <label className="sheet__label" htmlFor={destId}>
          {t("edit.destination")}
        </label>
        <div className="sheet__destination">
          <input
            id={destId}
            type="search"
            className="sheet__input"
            placeholder={t("form.searchPlaceholder")}
            autoComplete="off"
            disabled={!online}
            value={destText}
            onChange={(e) => {
              setDestText(e.target.value);
              setDestPlaceId(null);
              setDestPlace(null);
            }}
          />
          {(destPlaceId || destText) && (
            <button
              type="button"
              className="sheet__button sheet__button--quiet"
              aria-label={t("edit.clearLabel")}
              onClick={() => {
                setDestText("");
                setDestPlaceId(null);
                setDestPlace(null);
              }}
            >
              {t("edit.clear")}
            </button>
          )}
        </div>
        {!online && <p className="sheet__text">{t("form.needsConnection")}</p>}
        {destError && (
          <p role="alert" className="sheet__notice">
            {destError}
          </p>
        )}
        {searching && destResults.data?.length === 0 && <p className="sheet__text">{t("form.noPlaces")}</p>}
        {searching && destResults.data && destResults.data.length > 0 && (
          <ul className="sheet__results">
            {destResults.data.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="sheet__result"
                  onClick={() => {
                    setDestPlaceId(p.id);
                    setDestPlace(p);
                    setDestText(p.name);
                  }}
                >
                  <span className="sheet__result-name">{p.name}</span>
                  <span className="sheet__result-meta">{p.address ?? p.country_code}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <OriginField value={origin} onChange={setOrigin} />

        <div className="sheet__row">
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="trip-start">
              {t("edit.startDate")}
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
              {t("edit.endDate")}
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

        {exceedsDayCap(start, end) && (
          <p className="sheet__text">{t("form.dayCapHint", { max: MAX_GENERATED_DAYS })}</p>
        )}

        <fieldset className="sheet__segments">
          <legend className="sheet__label">{t("form.travelStyle")}</legend>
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
              {t("edit.vehicle")}
            </label>
            <select
              id="trip-vehicle"
              className="sheet__input"
              value={vehicle}
              onChange={(e) =>
                setVehicle(e.target.value as VehicleProfile | "")
              }
            >
              <option value="">{t("edit.vehicleNotSet")}</option>
              {VEHICLES.map((v) => (
                <option key={v} value={v}>
                  {VEHICLE_LABEL[v]}
                </option>
              ))}
            </select>
          </>
        )}

        {showDims && (
          <fieldset className="sheet__dimensions">
            <legend className="sheet__label">{t("edit.dimensions")}</legend>
            <p className="sheet__text">{t("edit.dimensionsHint")}</p>
            <div className="sheet__grid">
              {DIMENSIONS.map((d) => (
                <div key={d.key} className="sheet__field">
                  <label className="sheet__label" htmlFor={`trip-${d.key}`}>
                    {t(d.label)}
                  </label>
                  <input
                    id={`trip-${d.key}`}
                    className="sheet__input"
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    value={dims[d.key]}
                    aria-invalid={dimError === d.key || undefined}
                    aria-describedby={dimError === d.key ? `trip-${d.key}-error` : undefined}
                    onChange={(e) => {
                      setDims({ ...dims, [d.key]: e.target.value });
                      if (dimError === d.key) setDimError(null);
                    }}
                  />
                  {dimError === d.key && (
                    <p id={`trip-${d.key}-error`} role="alert" className="sheet__notice">
                      {t(d.error)}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </fieldset>
        )}

        <div className="sheet__row">
          <div className="sheet__field sheet__field--grow">
            <label className="sheet__label" htmlFor="trip-budget">
              {t("edit.dailyBudget")}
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
              {t("edit.currency")}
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

        {(vehicle !== (trip.vehicle_profile ?? "") || dimChanged) && (
          <p className="sheet__text">
            {t("edit.vehicleChange")}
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
            {t("form.cancel")}
          </button>
          <button
            type="submit"
            className="sheet__button"
          >
            {t("edit.save")}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
