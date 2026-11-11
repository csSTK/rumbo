import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiError } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import { useDesktopLayout } from "../../shared/styles/layout";
import { useDialogFocus } from "../../shared/ui/useDialogFocus";
import type { MapMarker } from "../map/TripMap";
import { placeSearchQuery, STYLE_LABEL, type PlaceResult, type TravelStyle } from "./api";
import { DAY_CAP_HINT, exceedsDayCap, writeCreateTripWithDestination } from "./local";
import "./create-trip-sheet.css";
import "./new-trip-sheet.css";

const TripMap = lazy(() => import("../map/TripMap"));
const STYLES = Object.keys(STYLE_LABEL) as TravelStyle[];

/**
 * "Where to?": the new-trip flow over a full-bleed map. Picking a place pins it on the map and
 * makes it the title and first stop; everything else can be set later. Saved locally first
 * (outbox), so it works offline.
 */
export function NewTripSheet({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (tripId: string) => void;
}) {
  const desktop = useDesktopLayout();
  const online = useOnlineStatus();
  const searchId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  useDialogFocus(formRef, { onClose, initialFocus: searchRef });

  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [place, setPlace] = useState<PlaceResult | null>(null);
  const [style, setStyle] = useState<TravelStyle>("road_trip");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Created once, so a retry after a failed write reuses it. */
  const [tripId] = useState(() => crypto.randomUUID());

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);

  const enabled = online && !place && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, null), enabled });

  const markers = useMemo<MapMarker[]>(
    () =>
      place
        ? [{ id: place.id, name: place.name, lngLat: [place.longitude, place.latitude], destination: true }]
        : [],
    [place],
  );

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (start && end && end < start)
      return setProblem("The end date must not be before the start date.");
    if (saving) return;
    setProblem(null);
    setFailed(false);
    setSaving(true);
    const id = tripId;
    writeCreateTripWithDestination(
      db,
      {
        id,
        title: place?.name ?? "New trip",
        start_date: start || null,
        end_date: end || null,
        travel_style: style,
        vehicle_profile: null,
        daily_budget_minor: null,
        daily_budget_currency: null,
      },
      place,
    ).then(
      () => onCreated(id),
      () => {
        setFailed(true);
        setSaving(false);
      },
    );
  }

  const searchError =
    enabled && results.isError
      ? results.error instanceof ApiError && results.error.status === 503
        ? "Place search is not configured on this server. You can still create the trip and add places later."
        : "Place search failed."
      : null;
  const message =
    problem ?? (failed ? "Could not save the trip on this device. Try again." : null);

  return (
    <div className="new-trip" data-layout={desktop ? "desktop" : "phone"}>
      <Suspense fallback={null}>
        <TripMap markers={markers} />
      </Suspense>
      <form
        ref={formRef}
        className="new-trip__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-trip-title"
        noValidate
        onSubmit={onSubmit}
      >
        <h2 id="new-trip-title" className="sheet__title">
          Where to?
        </h2>

        <div className="new-trip__search">
          <input
            ref={searchRef}
            id={searchId}
            type="search"
            className="sheet__input"
            aria-label="Where to?"
            placeholder="Search a place"
            autoComplete="off"
            disabled={!online}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (place) setPlace(null);
            }}
          />
          {!online && <p className="sheet__text">Place search needs a connection.</p>}
          {searchError && (
            <p role="alert" className="sheet__notice">
              {searchError}
            </p>
          )}
          {place && style === "city_trip" && (
            <p className="sheet__text">We'll plan inside {place.name}.</p>
          )}
          {enabled && results.data?.length === 0 && <p className="sheet__text">No places found.</p>}
          {enabled && results.data && results.data.length > 0 && (
            <ul className="new-trip__results">
              {results.data.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    className="new-trip__result"
                    onClick={() => {
                      setPlace(p);
                      setText(p.name);
                    }}
                  >
                    <span className="new-trip__result-name">{p.name}</span>
                    <span className="new-trip__result-meta">{p.address ?? p.country_code}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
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

        <div className="sheet__row">
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="new-trip-from">
              From
            </label>
            <input
              id="new-trip-from"
              className="sheet__input"
              type="date"
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          </div>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="new-trip-to">
              To
            </label>
            <input
              id="new-trip-to"
              className="sheet__input"
              type="date"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
            />
          </div>
        </div>

        {exceedsDayCap(start, end) && (
          <p className="sheet__text">{DAY_CAP_HINT}</p>
        )}

        <p className="sheet__text">Name, budget and members can be set later.</p>

        {message && (
          <p role="alert" className="sheet__notice">
            {message}
          </p>
        )}

        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="sheet__button" disabled={saving}>
            Create trip
          </button>
        </div>
      </form>
    </div>
  );
}
