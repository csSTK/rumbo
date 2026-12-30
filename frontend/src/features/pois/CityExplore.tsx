import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../shared/api/apiFetch";
import { AsyncListState } from "../../shared/ui/AsyncListState";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import type { Bbox } from "../trips/api";
import type { MapMarker } from "../map/TripMap";
import { RowMenu, type RowMenuItem } from "../../shared/ui/RowMenu";
import { CheckIcon, PlusIcon } from "../trips/day/icons";
import { wishlistSaveStatus } from "../wishlist/saveStatus";
import { CITY_POI_CATEGORIES, type CityPoiCategory, POI_CHIP_LABEL, type Poi, poiNearbyQuery } from "./api";
import { CHIP_DEBOUNCE_MS, useDebouncedValue } from "./useDebouncedValue";
import "./pois.css";

export interface CityExploreProps {
  /** Search anchor [lng, lat]: the day's last stop, else its stay place, else the trip destination (DaySheet). */
  near: [number, number] | null;
  /** Bounding box of the anchor's area (stay place, else destination); Explore searches inside it when present. */
  bbox?: Bbox | null;
  canEdit: boolean;
  onAdd: (poi: Poi, category: CityPoiCategory) => void;
  /** Collects a result as a candidate for a vote (editors). */
  onAddToVote?: (poi: Poi) => void;
  /** Saves a result to the trip wishlist (editors). */
  onSaveToWishlist?: (poi: Poi) => Promise<"saved" | "already"> | void;
  /** Result markers for the map; an empty list when cleared or unmounted. */
  onMarkers: (markers: MapMarker[]) => void;
}

const isCityCategory = (value: string | null): value is CityPoiCategory =>
  CITY_POI_CATEGORIES.includes(value as CityPoiCategory);

/** Walking radius for city categories. */
const CITY_RADIUS_KM = 1.5;

/** City trips: category chips, results around the anchor as list and map markers; tap to add. Online only. */
export function CityExplore({ near, bbox = null, canEdit, onAdd, onAddToVote, onSaveToWishlist, onMarkers }: CityExploreProps) {
  const { t } = useTranslation("pois");
  const online = useOnlineStatus();
  const [categories, setCategories] = useState<CityPoiCategory[]>([]);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [added, setAdded] = useState<{ text: string; error: boolean } | null>(null);
  // Bumped when the search changes, so a save that resolves later is dropped.
  const searchEpoch = useRef(0);
  const [addedIds, setAddedIds] = useState<ReadonlySet<string>>(new Set());
  // Result rows by POI id, so a tapped map marker can scroll its row into view.
  const rows = useRef(new Map<string, HTMLLIElement>());

  // The chips update at once; the search waits for a short pause so a burst of toggles sends one request.
  const debouncedCategories = useDebouncedValue(categories, CHIP_DEBOUNCE_MS);
  const ordered = CITY_POI_CATEGORIES.filter((c) => debouncedCategories.includes(c));
  const options = online && near && ordered.length > 0 ? poiNearbyQuery(near, ordered, CITY_RADIUS_KM, bbox) : null;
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
        onSelect: () => selectMarker(p.id),
      })),
    );
  }, [pois, onMarkers]);
  useEffect(() => () => onMarkers([]), [onMarkers]);

  function selectMarker(id: string) {
    setHighlightId(id);
    // Scrolls only the row, never the page or the focus; reduced motion jumps instead of animating.
    const row = rows.current.get(id);
    if (typeof row?.scrollIntoView !== "function") return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    row.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
  }

  function toggle(c: CityPoiCategory) {
    searchEpoch.current += 1;
    setAdded(null);
    setHighlightId(null);
    setCategories((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : [...cs, c]));
  }

  async function save(poi: Poi) {
    const epoch = searchEpoch.current;
    const status = await wishlistSaveStatus(() => onSaveToWishlist?.(poi), poi.name, t);
    if (epoch !== searchEpoch.current) return;
    setAdded(status);
  }

  function add(poi: Poi) {
    setAddedIds((ids) => new Set(ids).add(poi.id));
    onAdd(poi, isCityCategory(poi.category) ? poi.category : ordered[0]);
    setAdded({ text: t("city.added", { name: poi.name }), error: false });
  }

  return (
    <section className="poi-search" aria-label={t("city.title")}>
      <h2 className="poi-search__title">{t("city.title")}</h2>
      <div className="poi-search__chips" role="group" aria-label={t("placeTypes")}>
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
      {!online && <p className="day-sheet__hint">{t("needsConnection")}</p>}
      {online && !near && (
        <p className="day-sheet__hint">{t("city.needAnchor")}</p>
      )}

      {added && (
        <p role={added.error ? "alert" : "status"} className={added.error ? "day-sheet__notice" : "day-sheet__hint"}>
          {added.text}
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

      <ul className="add-stop__results city-explore__list">
        {pois?.map((p) => {
          const isAdded = addedIds.has(p.id);
          const menu: RowMenuItem[] = [];
          if (canEdit && onSaveToWishlist) menu.push({ key: "wishlist", label: t("wishlist:saveToWishlist"), onSelect: () => void save(p) });
          if (canEdit && onAddToVote) menu.push({ key: "vote", label: t("addToVote"), onSelect: () => onAddToVote(p) });
          return (
            <li
              key={p.id}
              ref={(el) => {
                if (el) rows.current.set(p.id, el);
                else rows.current.delete(p.id);
              }}
              className="city-explore__item"
              aria-current={highlightId === p.id || undefined}
            >
              {canEdit ? (
                <button
                  type="button"
                  className="add-stop__result city-explore__add"
                  aria-label={isAdded ? t("city.alreadyAdded", { name: p.name }) : t("city.addAsStop", { name: p.name })}
                  disabled={isAdded}
                  onClick={() => add(p)}
                >
                  <PoiText poi={p} />
                  {isAdded ? <CheckIcon /> : <PlusIcon />}
                </button>
              ) : (
                <div className="add-stop__result">
                  <PoiText poi={p} />
                </div>
              )}
              {menu.length > 0 && <RowMenu label={t("city.moreActions", { name: p.name })} items={menu} />}
            </li>
          );
        })}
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
