import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { meQuery } from "../auth/api";
import { amountProblem, appLanguage, decimalSeparator as appDecimalSeparator, parseAmount, parseAmountMinor } from "../../shared/i18n/amount";
import { currencyExponent, fromMinor } from "../../shared/money";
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

/** The decimal separator of a language's number format ("," for de, es and fr, "." for en). */
export function decimalSeparator(language: string): string {
  try {
    return new Intl.NumberFormat(language).formatToParts(1.1).find((p) => p.type === "decimal")?.value ?? ".";
  } catch {
    return ".";
  }
}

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

/** A server decimal string ("6.50") as editable text ("6.5"). */
function fuelText(value: string | null | undefined): string {
  return value == null ? "" : String(Number(value));
}

/** Input text to a normalised decimal string: null when empty, undefined when not a positive number. A comma is accepted. */
function parseFuel(text: string): string | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // The fuel price and consumption are exempt from the thousands rule: 1,799 and 1.799 stay decimals.
  const normalized = parseAmount(trimmed, appLanguage(), { thousands: false });
  const n = normalized === null ? NaN : Number(normalized);
  return Number.isFinite(n) && n > 0 ? String(n) : undefined;
}

function sameDecimal(next: string | null, stored: string | null | undefined): boolean {
  return next === null ? stored == null : stored != null && Number(stored) === Number(next);
}

/** The edit-trip form (only changed fields are saved). New trips use NewTripSheet. */
export function CreateTripSheet({
  onClose,
  trip: liveTrip,
}: {
  onClose: () => void;
  trip: Trip;
}) {
  const { t, i18n } = useTranslation("trips");
  // The trip as it was when the form opened: every default and the changed-fields comparison use it, so a pull that
  // updates the live prop meanwhile is never written back with the form's stale copy.
  const [trip] = useState(liveTrip);
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(trip.title ?? "");
  const [start, setStart] = useState(trip.start_date ?? "");
  const [end, setEnd] = useState(trip.end_date ?? "");
  const [style, setStyle] = useState<TravelStyle>(trip.travel_style ?? "road_trip");
  const [vehicle, setVehicle] = useState<VehicleProfile | "">(trip.vehicle_profile ?? "");
  const [dims, setDims] = useState<Record<DimensionKey, string>>(() => {
    const separator = decimalSeparator(i18n.language);
    const text = (n: number | null | undefined) => (n == null ? "" : String(n).replace(".", separator));
    return {
      vehicle_height_m: text(trip.vehicle_height_m),
      vehicle_width_m: text(trip.vehicle_width_m),
      vehicle_length_m: text(trip.vehicle_length_m),
      vehicle_weight_t: text(trip.vehicle_weight_t),
    };
  });
  const [budget, setBudget] = useState(
    trip.daily_budget_minor != null && trip.daily_budget_currency
      ? String(fromMinor(trip.daily_budget_minor, trip.daily_budget_currency)).replace(".", appDecimalSeparator())
      : "",
  );
  // Until the user types a currency, the field follows the stored budget currency, else the trip's currency, else the user's home
  // currency (EUR while the user is not loaded), so a late-arriving user never overwrites input.
  const home = useQuery(meQuery).data?.home_currency;
  const [typedCurrency, setTypedCurrency] = useState<string | null>(null);
  const currency = typedCurrency ?? trip.daily_budget_currency ?? (trip.currency || home) ?? "EUR";
  // Fuel cost (road trips with a vehicle): decimals are edited as text; the server sends strings.
  const [consumption, setConsumption] = useState(fuelText(trip.fuel_consumption_per_100));
  const [fuelPrice, setFuelPrice] = useState(fuelText(trip.fuel_price));
  const [typedFuelCurrency, setTypedFuelCurrency] = useState<string | null>(null);
  const fuelCurrency = typedFuelCurrency ?? trip.fuel_price_currency ?? trip.currency ?? home ?? "EUR";
  const showFuel = style === "road_trip" && vehicle !== "";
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
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const showDims = style === "road_trip" && vehicle === "camper";
  // The vehicle the trip would save: null for every style but road trip, so a switch to another style recalculates too.
  const savedVehicle = style === "road_trip" && vehicle ? vehicle : null;
  // The server recalculates the legs when a trip moves to or from a city trip, with or without a vehicle.
  const cityChanged = (style === "city_trip") !== ((trip.travel_style ?? "road_trip") === "city_trip");
  const dimChanged =
    showDims &&
    DIMENSIONS.some((d) => {
      const parsed = parseDimension(dims[d.key], d);
      return !Number.isNaN(parsed) && parsed !== (trip[d.key] ?? null);
    });
  const vehicleChanged = savedVehicle !== (trip.vehicle_profile ?? null) || dimChanged;

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return setProblem(t("edit.titleRequired"));
    if (start && end && end < start)
      return setProblem(t("form.endBeforeStart"));
    let minor: number | null = null;
    if (budget.trim()) {
      if (!/^[A-Za-z]{3}$/.test(currency.trim()))
        return setProblem(t("edit.currencyInvalid"));
      const exponent = currencyExponent(currency);
      minor = parseAmountMinor(budget, appLanguage(), exponent);
      if (minor === null) {
        setProblem(null);
        setBudgetError(
          amountProblem(budget, appLanguage(), exponent) === "decimals"
            ? t("edit.budgetDecimals", { count: exponent })
            : t("edit.budgetInvalid"),
        );
        formRef.current?.querySelector<HTMLInputElement>("#trip-budget")?.focus();
        return;
      }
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
    const fuel: Record<string, string | null> = {};
    if (showFuel) {
      const cons = parseFuel(consumption);
      if (cons === undefined) return setProblem(t("fuel.consumptionInvalid"));
      const price = parseFuel(fuelPrice);
      if (price === undefined) return setProblem(t("fuel.priceInvalid"));
      if (price !== null && !/^[A-Za-z]{3}$/.test(fuelCurrency.trim()))
        return setProblem(t("edit.currencyInvalid"));
      const cur = price === null ? null : fuelCurrency.trim().toUpperCase();
      if (!sameDecimal(cons, trip.fuel_consumption_per_100)) fuel.fuel_consumption_per_100 = cons;
      if (!sameDecimal(price, trip.fuel_price)) fuel.fuel_price = price;
      if (cur !== (trip.fuel_price_currency ?? null)) fuel.fuel_price_currency = cur;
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
    Object.assign(changed, fuel);
    if (Object.keys(changed).length === 0) return onClose();
    void save(changed as TripPatch, Object.keys(fuel).length > 0);
  }

  async function save(patch: TripPatch, hasFuel: boolean) {
    try {
      // The server rejects fuel fields on a create, and an edit would merge into a pending create.
      if (hasFuel && (await db.outbox.get(`trips:${trip.id}`))?.base_version === null) {
        return setProblem(t("fuel.syncFirst"));
      }
      await writePatchTripWithDestination(db, trip.id, patch, destPlace, origin.place);
      onClose();
    } catch {
      setFailed(true);
    }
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
              aria-invalid={budgetError !== null || undefined}
              aria-describedby={budgetError !== null ? "trip-budget-error" : undefined}
              onChange={(e) => {
                setBudget(e.target.value);
                setBudgetError(null);
              }}
            />
            {budgetError !== null && (
              <p id="trip-budget-error" role="alert" className="sheet__notice">
                {budgetError}
              </p>
            )}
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

        {showFuel && (
          <fieldset className="sheet__group">
            <legend className="sheet__label">{t(vehicle === "ev" ? "fuel.titleEv" : "fuel.title")}</legend>
            <label className="sheet__label" htmlFor="trip-fuel-consumption">
              {t("fuel.consumption", { unit: vehicle === "ev" ? "kWh" : "l" })}
            </label>
            <input
              id="trip-fuel-consumption"
              className="sheet__input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={consumption}
              onChange={(e) => setConsumption(e.target.value)}
            />
            <div className="sheet__row">
              <div className="sheet__field sheet__field--grow">
                <label className="sheet__label" htmlFor="trip-fuel-price">
                  {t("fuel.price", { unit: vehicle === "ev" ? "kWh" : t("fuel.litre") })}
                </label>
                <input
                  id="trip-fuel-price"
                  className="sheet__input"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={fuelPrice}
                  onChange={(e) => setFuelPrice(e.target.value)}
                />
              </div>
              <div className="sheet__field">
                <label className="sheet__label" htmlFor="trip-fuel-currency">
                  {t("fuel.currency")}
                </label>
                <input
                  id="trip-fuel-currency"
                  className="sheet__input sheet__input--code"
                  type="text"
                  maxLength={3}
                  autoCapitalize="characters"
                  autoComplete="off"
                  value={fuelCurrency}
                  onChange={(e) => setTypedFuelCurrency(e.target.value)}
                />
              </div>
            </div>
            {fuelPrice.trim() &&
              !trip.fuel_price_trip &&
              fuelCurrency.trim().toUpperCase() !== (trip.currency ?? "").toUpperCase() && (
                <p className="sheet__text">{t("fuel.afterSync")}</p>
              )}
          </fieldset>
        )}

        {(vehicleChanged || cityChanged) && (
          <p className="sheet__text">
            {t(vehicleChanged ? "edit.vehicleChange" : "edit.styleChange")}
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
