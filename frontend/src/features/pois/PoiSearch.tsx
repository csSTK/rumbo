import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../shared/api/apiFetch";
import { AsyncListState } from "../../shared/ui/AsyncListState";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import type { Day, Leg } from "../trips/api";
import { ChevronLeftIcon, PlusIcon } from "../trips/day/icons";
import { legsForDay } from "../trips/day/stats";
import type { MapMarker } from "../map/TripMap";
import {
  type Poi,
  type PoiCategory,
  POI_CATEGORIES,
  POI_CHIP_LABEL,
  poiAlongQuery,
  poiNearbyQuery,
} from "./api";
import { CHIP_DEBOUNCE_MS, useDebouncedValue } from "./useDebouncedValue";
import "./pois.css";

export interface PoiSearchProps {
  tripId: string;
  days: Day[];
  /** The day whose last stop or legs the search is anchored to. */
  selected: Day;
  legs: Leg[];
  canEdit: boolean;
  onAdd: (dayId: string, poi: Poi, category: PoiCategory) => void;
  /** Collects a result as a candidate for a vote (editors). */
  onAddToVote?: (poi: Poi) => void;
  /** Saves a result to the trip wishlist (editors). */
  onSaveToWishlist?: (poi: Poi) => void;
  /** Result markers for the map; an empty list when the search is cleared or unmounted. */
  onMarkers: (markers: MapMarker[]) => void;
}

type Scope = "near" | "along";

const isCategory = (value: string | null): value is PoiCategory =>
  POI_CATEGORIES.includes(value as PoiCategory);

/** Category chips, "near the last stop" or "along a leg", results as list and map markers. Online only. */
export function PoiSearch({ tripId, days, selected, legs, canEdit, onAdd, onAddToVote, onSaveToWishlist, onMarkers }: PoiSearchProps) {
  const { t } = useTranslation("pois");
  const online = useOnlineStatus();
  const scopeName = useId();
  const [categories, setCategories] = useState<PoiCategory[]>([]);
  const [scope, setScope] = useState<Scope>("near");
  const [legId, setLegId] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [targetDayId, setTargetDayId] = useState(selected.id);
  const [added, setAdded] = useState<string | null>(null);

  const last = selected.stops[selected.stops.length - 1];
  const near: [number, number] | null = last ? [last.place.longitude, last.place.latitude] : null;

  const names = useMemo(
    () => new Map(days.flatMap((d) => d.stops.map((s) => [s.id, s.place.name] as const))),
    [days],
  );
  const routedLegs = legsForDay(days, selected, legs).filter(
    (l): l is Leg & { id: string } => l.id !== undefined && (l.geometry?.length ?? 0) >= 2,
  );
  const chosenLeg = routedLegs.find((l) => l.id === legId) ?? null;

  // The chips update at once; the search waits for a short pause so a burst of toggles sends one request.
  const debouncedCategories = useDebouncedValue(categories, CHIP_DEBOUNCE_MS);
  const ordered = POI_CATEGORIES.filter((c) => debouncedCategories.includes(c));
  let options = null;
  if (online && ordered.length > 0) {
    if (scope === "near" && near) options = poiNearbyQuery(near, ordered);
    if (scope === "along" && chosenLeg) options = poiAlongQuery(tripId, chosenLeg.id, ordered);
  }
  const results = useQuery({
    ...(options ?? poiNearbyQuery([0, 0], [])),
    enabled: options !== null,
  });
  const pois = options ? results.data : undefined;
  const opened = pois?.find((p) => p.id === openId) ?? null;

  useEffect(() => {
    onMarkers(
      (pois ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        lngLat: [p.longitude, p.latitude],
        destination: false,
        poi: true,
        onSelect: () => {
          setAdded(null);
          setOpenId(p.id);
        },
      })),
    );
  }, [pois, onMarkers]);
  useEffect(() => () => onMarkers([]), [onMarkers]);

  function toggle(c: PoiCategory) {
    setAdded(null);
    setOpenId(null);
    setCategories((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : [...cs, c]));
  }

  function add(poi: Poi) {
    const category = isCategory(poi.category) ? poi.category : ordered[0];
    onAdd(targetDayId, poi, category);
    const index = days.findIndex((d) => d.id === targetDayId);
    setAdded(t("search.added", { name: poi.name, number: index + 1 }));
    setOpenId(null);
  }

  return (
    <section className="poi-search" aria-label={t("search.title")}>
      <h2 className="poi-search__title">{t("search.title")}</h2>
      <div className="poi-search__chips" role="group" aria-label={t("placeTypes")}>
        {POI_CATEGORIES.map((c) => (
          <button
            key={c}
            type="button"
            className="day-sheet__pill"
            aria-pressed={categories.includes(c)}
            disabled={!online}
            onClick={() => toggle(c)}
          >
            {POI_CHIP_LABEL[c]}
          </button>
        ))}
      </div>
      {!online && <p className="day-sheet__hint">{t("needsConnection")}</p>}

      <fieldset className="poi-search__scope">
        <legend className="poi-search__legend">{t("search.area")}</legend>
        <label className="poi-search__radio">
          <input
            type="radio"
            name={scopeName}
            checked={scope === "near"}
            onChange={() => setScope("near")}
          />
          <span>{t("search.near")}</span>
        </label>
        <label className="poi-search__radio">
          <input
            type="radio"
            name={scopeName}
            checked={scope === "along"}
            onChange={() => setScope("along")}
          />
          <span>{t("search.along")}</span>
        </label>
      </fieldset>

      {scope === "near" && !near && <p className="day-sheet__hint">{t("search.needStop")}</p>}
      {scope === "along" &&
        (routedLegs.length === 0 ? (
          <p className="day-sheet__hint">{t("search.noLegs")}</p>
        ) : (
          <label className="stop-detail__field">
            <span>{t("search.leg")}</span>
            <select value={legId} onChange={(e) => setLegId(e.target.value)}>
              <option value="">{t("search.chooseLeg")}</option>
              {routedLegs.map((l) => (
                <option key={l.id} value={l.id}>
                  {t("search.legOption", { from: names.get(l.from_stop_id), to: names.get(l.to_stop_id) })}
                </option>
              ))}
            </select>
          </label>
        ))}

      {added && (
        <p role="status" className="day-sheet__hint">
          {added}
        </p>
      )}
      {options && (
        <AsyncListState
          loading={results.isLoading}
          error={
            results.isError ? (results.error instanceof ApiError && results.error.status === 429 ? t("rate") : t("loadFailed")) : null
          }
          onRetry={() => void results.refetch()}
        />
      )}
      {options && results.data?.length === 0 && <p className="day-sheet__hint">{t("nothing")}</p>}

      {opened ? (
        <div className="poi-search__detail">
          <button type="button" className="day-sheet__text-button" onClick={() => setOpenId(null)}>
            <ChevronLeftIcon />
            <span>{t("search.back")}</span>
          </button>
          <h3 className="stop-detail__title">{opened.name}</h3>
          <p className="stop-detail__meta">{opened.address ?? opened.country_code}</p>
          <p className="poi-search__hours">
            <span className="poi-search__hours-label">{t("search.hours")}</span>
            {opened.opening_hours ?? t("search.notListed")}
          </p>
          {Object.entries(opened.details).map(([key, value]) => (
            <p key={key} className="stop-detail__meta">
              {key}: {value}
            </p>
          ))}
          {canEdit && (
            <>
              <label className="stop-detail__field">
                <span>{t("search.addTo")}</span>
                <select value={targetDayId} onChange={(e) => setTargetDayId(e.target.value)}>
                  {days.map((d, i) => (
                    <option key={d.id} value={d.id}>
                      {t("search.day", { number: i + 1 })}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className="day-sheet__primary" onClick={() => add(opened)}>
                {t("search.addAsStop")}
              </button>
              {onSaveToWishlist && (
                <button
                  type="button"
                  className="day-sheet__secondary"
                  aria-label={t("wishlist:saveNamed", { name: opened.name })}
                  onClick={() => {
                    onSaveToWishlist(opened);
                    setAdded(t("wishlist:savedToWishlist", { name: opened.name }));
                  }}
                >
                  {t("wishlist:saveToWishlist")}
                </button>
              )}
              {onAddToVote && (
                <button type="button" className="day-sheet__secondary" onClick={() => onAddToVote(opened)}>
                  {t("addToVote")}
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="add-stop__results">
          {pois?.map((p) => (
            <button
              key={p.id}
              type="button"
              className="add-stop__result"
              aria-label={t("search.details", { name: p.name })}
              onClick={() => setOpenId(p.id)}
            >
              <span className="stop-row__text">
                <span className="stop-row__name">{p.name}</span>
                <span className="stop-row__meta">{p.opening_hours ?? p.address ?? p.country_code}</span>
              </span>
              <PlusIcon />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
