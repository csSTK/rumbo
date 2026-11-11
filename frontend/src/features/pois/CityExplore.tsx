import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError } from "../../shared/api/apiFetch";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import type { MapMarker } from "../map/TripMap";
import { PlusIcon } from "../trips/day/icons";
import { CITY_POI_CATEGORIES, type CityPoiCategory, POI_CHIP_LABEL, type Poi, poiNearbyQuery } from "./api";
import "./pois.css";

export interface CityExploreProps {
  /** Search anchor [lng, lat]: the day's last stop, else its stay place, else the trip destination (DaySheet). */
  near: [number, number] | null;
  canEdit: boolean;
  onAdd: (poi: Poi, category: CityPoiCategory) => void;
  /** Collects a result as a candidate for a vote (editors). */
  onAddToVote?: (poi: Poi) => void;
  /** Result markers for the map; an empty list when cleared or unmounted. */
  onMarkers: (markers: MapMarker[]) => void;
}

const isCityCategory = (value: string | null): value is CityPoiCategory =>
  CITY_POI_CATEGORIES.includes(value as CityPoiCategory);

/** Walking radius for city categories. */
const CITY_RADIUS_KM = 1.5;

/** City trips: category chips, results around the anchor as list and map markers; tap to add. Online only. */
export function CityExplore({ near, canEdit, onAdd, onAddToVote, onMarkers }: CityExploreProps) {
  const online = useOnlineStatus();
  const [categories, setCategories] = useState<CityPoiCategory[]>([]);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);

  const ordered = CITY_POI_CATEGORIES.filter((c) => categories.includes(c));
  const options = online && near && ordered.length > 0 ? poiNearbyQuery(near, ordered, CITY_RADIUS_KM) : null;
  const results = useQuery({
    ...(options ?? poiNearbyQuery([0, 0], [])),
    enabled: options !== null,
  });
  const pois = options ? results.data : undefined;

  useEffect(() => {
    onMarkers(
      (pois ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        lngLat: [p.longitude, p.latitude],
        destination: false,
        poi: true,
        onSelect: () => setHighlightId(p.id),
      })),
    );
  }, [pois, onMarkers]);
  useEffect(() => () => onMarkers([]), [onMarkers]);

  function toggle(c: CityPoiCategory) {
    setAdded(null);
    setHighlightId(null);
    setCategories((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : [...cs, c]));
  }

  function add(poi: Poi) {
    onAdd(poi, isCityCategory(poi.category) ? poi.category : ordered[0]);
    setAdded(`Added ${poi.name}.`);
  }

  return (
    <section className="poi-search" aria-label="Explore nearby">
      <h2 className="poi-search__title">Explore nearby</h2>
      <div className="poi-search__chips" role="group" aria-label="Place types">
        {CITY_POI_CATEGORIES.map((c) => (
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
      {!online && <p className="day-sheet__hint">Searching places needs a connection.</p>}
      {online && !near && (
        <p className="day-sheet__hint">Add a stop or set a destination to explore nearby.</p>
      )}

      {added && (
        <p role="status" className="day-sheet__hint">
          {added}
        </p>
      )}
      {options && results.isError && (
        <p role="alert" className="day-sheet__notice">
          {results.error instanceof ApiError && results.error.status === 429
            ? "Too many searches. Try again in a minute."
            : "Could not load places. Try again later."}
        </p>
      )}
      {options && results.data?.length === 0 && <p className="day-sheet__hint">Nothing found here.</p>}

      <ul className="add-stop__results city-explore__list">
        {pois?.map((p) => (
          <li key={p.id} className="city-explore__item" aria-current={highlightId === p.id || undefined}>
            {canEdit ? (
              <button
                type="button"
                className="add-stop__result city-explore__add"
                aria-label={`Add ${p.name} as stop`}
                onClick={() => add(p)}
              >
                <PoiText poi={p} />
                <PlusIcon />
              </button>
            ) : (
              <div className="add-stop__result">
                <PoiText poi={p} />
              </div>
            )}
            {canEdit && onAddToVote && (
              <button
                type="button"
                className="day-sheet__secondary"
                aria-label={`Add ${p.name} to vote`}
                onClick={() => onAddToVote(p)}
              >
                Add to vote
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function PoiText({ poi }: { poi: Poi }) {
  return (
    <span className="stop-row__text">
      <span className="stop-row__name">{poi.name}</span>
      <span className="stop-row__meta">{poi.opening_hours ?? poi.address ?? poi.country_code}</span>
    </span>
  );
}
