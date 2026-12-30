import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NewTabHint } from "../../shared/ui/NewTabHint";
import { useFormatters } from "../../shared/i18n";
import { ApiError } from "../../shared/api/apiFetch";
import { AsyncListState } from "../../shared/ui/AsyncListState";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import type { Day, Leg, Lodging, VehicleProfile } from "../trips/api";
import { ConfirmDialog } from "../trips/ConfirmDialog";
import { RowMenu, type RowMenuItem } from "../../shared/ui/RowMenu";
import { CheckIcon, ChevronLeftIcon, PlusIcon } from "../trips/day/icons";
import { legsForDay } from "../trips/day/stats";
import type { MapMarker } from "../map/TripMap";
import {
  type Poi,
  type PoiCategory,
  CAMPER_POI_CATEGORIES,
  POI_CHIP_LABEL,
  type PoiServices,
  poiCategoriesFor,
  poiAlongQuery,
  poiNearbyQuery,
} from "./api";
import { CHIP_DEBOUNCE_MS, useDebouncedValue } from "./useDebouncedValue";
import { wishlistSaveStatus } from "../wishlist/saveStatus";
import "./pois.css";

export interface PoiSearchProps {
  tripId: string;
  days: Day[];
  /** The day whose last stop or legs the search is anchored to. */
  selected: Day;
  legs: Leg[];
  canEdit: boolean;
  /** The trip's vehicle profile; camper trips also search overnight parking and dump stations. */
  vehicleProfile?: VehicleProfile | null;
  onAdd: (dayId: string, poi: Poi, category: PoiCategory) => void;
  /** The trip's lodgings, to name the one an overnight parking result would replace. */
  lodgings?: Lodging[];
  /** Makes an overnight parking result the lodging of a day (editors); resolves to false when the write failed. */
  onUseAsLodging?: (dayId: string, poi: Poi) => Promise<boolean>;
  /** Collects a result as a candidate for a vote (editors). */
  onAddToVote?: (poi: Poi) => void;
  /** Saves a result to the trip wishlist (editors). */
  onSaveToWishlist?: (poi: Poi) => Promise<"saved" | "already"> | void;
  /** Result markers for the map; an empty list when the search is cleared or unmounted. */
  onMarkers: (markers: MapMarker[]) => void;
}

type Scope = "near" | "along";

const isCategory = (value: string | null): value is PoiCategory =>
  CAMPER_POI_CATEGORIES.includes(value as PoiCategory);

/** Category chips, "near the last stop" or "along a leg", results as list and map markers. Online only. */
export function PoiSearch({ tripId, days, selected, legs, canEdit, vehicleProfile, lodgings, onUseAsLodging, onAdd, onAddToVote, onSaveToWishlist, onMarkers }: PoiSearchProps) {
  const { t } = useTranslation("pois");
  const online = useOnlineStatus();
  const scopeName = useId();
  const available = poiCategoriesFor(vehicleProfile);
  const [categories, setCategories] = useState<PoiCategory[]>([]);
  const [scope, setScope] = useState<Scope>("near");
  const [legId, setLegId] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [targetDayId, setTargetDayId] = useState(selected.id);
  const [added, setAdded] = useState<{ text: string; error: boolean } | null>(null);
  // Bumped when the search changes, so a save that resolves later is dropped.
  const searchEpoch = useRef(0);
  const [addedIds, setAddedIds] = useState<ReadonlySet<string>>(new Set());
  const [lodgingFailed, setLodgingFailed] = useState(false);
  const [writingLodging, setWritingLodging] = useState(false);
  const writing = useRef(false);
  const [replacing, setReplacing] = useState<Poi | null>(null);

  async function saveToWishlist(poi: Poi) {
    const epoch = searchEpoch.current;
    const status = await wishlistSaveStatus(() => onSaveToWishlist?.(poi), poi.name, t);
    if (epoch !== searchEpoch.current) return;
    setAdded(status);
  }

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
  const ordered = available.filter((c) => debouncedCategories.includes(c));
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
    searchEpoch.current += 1;
    setAdded(null);
    setLodgingFailed(false);
    setOpenId(null);
    setCategories((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : [...cs, c]));
  }

  function add(poi: Poi) {
    if (addedIds.has(poi.id)) return;
    setAddedIds((ids) => new Set(ids).add(poi.id));
    const category = isCategory(poi.category) ? poi.category : ordered[0];
    setLodgingFailed(false);
    onAdd(targetDayId, poi, category);
    const index = days.findIndex((d) => d.id === targetDayId);
    setAdded({ text: t("search.added", { name: poi.name, number: index + 1 }), error: false });
    setOpenId(null);
  }

  async function useAsLodging(poi: Poi) {
    setReplacing(null);
    setLodgingFailed(false);
    setAdded(null);
    if (!onUseAsLodging || writing.current) return;
    writing.current = true;
    setWritingLodging(true);
    let ok = false;
    try {
      ok = await onUseAsLodging(targetDayId, poi);
    } finally {
      writing.current = false;
      setWritingLodging(false);
    }
    if (!ok) {
      setLodgingFailed(true);
      return;
    }
    const index = days.findIndex((d) => d.id === targetDayId);
    setAdded({ text: t("search.lodgingDone", { name: poi.name, number: index + 1 }), error: false });
    setOpenId(null);
  }

  function askLodging(poi: Poi) {
    const day = days.find((d) => d.id === targetDayId);
    if (day?.lodging_id) setReplacing(poi);
    else void useAsLodging(poi);
  }

  const replacedDay = days.findIndex((d) => d.id === targetDayId);
  const replacedPlace = lodgings?.find((l) => l.id === days[replacedDay]?.lodging_id)?.place.name ?? t("search.otherPlace");

  return (
    <section className="poi-search" aria-label={t("search.title")}>
      <h2 className="poi-search__title">{t("search.title")}</h2>
      <div className="poi-search__chips" role="group" aria-label={t("placeTypes")}>
        {available.map((c) => (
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
        <p role={added.error ? "alert" : "status"} className={added.error ? "day-sheet__notice" : "day-sheet__hint"}>
          {added.text}
        </p>
      )}
      {lodgingFailed && (
        <p role="alert" className="day-sheet__hint">
          {t("search.lodgingFailed")}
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
          <ServiceList services={opened.services} />
          <DetailRows details={opened.details} />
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
              <button type="button" className="day-sheet__primary" disabled={addedIds.has(opened.id)} onClick={() => add(opened)}>
                {addedIds.has(opened.id) ? t("search.alreadyAdded", { name: opened.name }) : t("search.addAsStop")}
              </button>
              {onUseAsLodging && opened.category === "overnight_parking" && (
                <button type="button" className="day-sheet__secondary" disabled={writingLodging} onClick={() => askLodging(opened)}>
                  {t("search.useAsLodging")}
                </button>
              )}
              {onSaveToWishlist && (
                <button
                  type="button"
                  className="day-sheet__secondary"
                  aria-label={t("wishlist:saveNamed", { name: opened.name })}
                  onClick={() => void saveToWishlist(opened)}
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
          {pois?.map((p) => {
            const isAdded = addedIds.has(p.id);
            const menu: RowMenuItem[] = [];
            if (canEdit && onSaveToWishlist)
              menu.push({
                key: "wishlist",
                label: t("wishlist:saveToWishlist"),
                onSelect: () => void saveToWishlist(p),
              });
            if (canEdit && onAddToVote) menu.push({ key: "vote", label: t("addToVote"), onSelect: () => onAddToVote(p) });
            return (
              <div key={p.id} className="add-stop__row">
                <button
                  type="button"
                  className="add-stop__result"
                  aria-label={t("search.details", { name: p.name })}
                  onClick={() => setOpenId(p.id)}
                >
                  <span className="stop-row__text">
                    <span className="stop-row__name">{p.name}</span>
                    <span className="stop-row__meta">{p.opening_hours ?? p.address ?? p.country_code}</span>
                  </span>
                </button>
                {canEdit && (
                  <button
                    type="button"
                    className="poi-search__add"
                    aria-label={isAdded ? t("search.alreadyAdded", { name: p.name }) : t("search.addAsStopNamed", { name: p.name })}
                    disabled={isAdded}
                    onClick={() => add(p)}
                  >
                    {isAdded ? <CheckIcon /> : <PlusIcon />}
                  </button>
                )}
                {menu.length > 0 && <RowMenu label={t("search.moreActions", { name: p.name })} items={menu} />}
              </div>
            );
          })}
        </div>
      )}
      {replacing && (
        <ConfirmDialog
          title={t("search.replaceTitle")}
          message={t("search.replaceMessage", { number: replacedDay + 1, place: replacedPlace })}
          confirmLabel={t("search.replaceConfirm")}
          onCancel={() => setReplacing(null)}
          onConfirm={() => void useAsLodging(replacing)}
        />
      )}
    </section>
  );
}

const SERVICE_KEYS = ["water", "dump_grey", "dump_black", "power", "toilets", "showers"] as const;

/** Only http(s) links are rendered; anything else is dropped. */
function safeUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

const SOCKET_TYPES = [
  "type2",
  "type2_combo",
  "chademo",
  "type1",
  "type1_combo",
  "schuko",
  "cee_blue",
  "cee_red_16a",
  "cee_red_32a",
  "tesla_supercharger",
  "tesla_destination",
] as const;

/**
 * Charging details the backend sends (`capacity`, `socket:<type>`) as labelled rows. Keys without a
 * label and values that are neither a count nor "yes" are dropped, never shown raw.
 */
function DetailRows({ details }: { details: Record<string, string> }) {
  const { t } = useTranslation("pois");
  const { formatNumber } = useFormatters();
  const rows: { key: string; text: string }[] = [];
  for (const [key, raw] of Object.entries(details)) {
    const value = raw.trim();
    let name: string | null = null;
    if (key === "capacity") name = t("details.capacity");
    else if (key.startsWith("socket:")) {
      const type = SOCKET_TYPES.find((s) => key === `socket:${s}`);
      if (type) name = t(`details.socket.${type}`);
    }
    if (!name) continue;
    if (/^\d{1,5}$/.test(value)) rows.push({ key, text: t("details.row", { name, value: formatNumber(Number(value)) }) });
    else if (value === "yes") rows.push({ key, text: t("services.yes", { name }) });
  }
  return (
    <>
      {rows.map((r) => (
        <p key={r.key} className="stop-detail__meta">
          {r.text}
        </p>
      ))}
    </>
  );
}

/** Camper services as rows with an explicit yes or no; unknown (null) services are left out. */
function ServiceList({ services }: { services?: PoiServices | null }) {
  const { t } = useTranslation("pois");
  if (!services) return null;
  const known = SERVICE_KEYS.filter((k) => services[k] !== null && services[k] !== undefined);
  const website = safeUrl(services.website);
  const hasFee = services.fee !== null && services.fee !== undefined;
  if (known.length === 0 && !hasFee && !services.max_stay && !website) return null;
  return (
    <>
      {(known.length > 0 || hasFee || services.max_stay) && (
        <ul className="poi-services" aria-label={t("services.title")}>
          {known.map((k) => (
            <li key={k} className="poi-services__item" data-state={services[k] ? "yes" : "no"}>
              {t(services[k] ? "services.yes" : "services.no", { name: t(`services.${k}`) })}
            </li>
          ))}
          {hasFee && (
            <li className="poi-services__item" data-state={services.fee ? "no" : "yes"}>
              {t(services.fee ? "services.fee" : "services.free")}
            </li>
          )}
          {services.max_stay && (
            <li className="poi-services__item">{t("services.maxStay", { value: services.max_stay })}</li>
          )}
        </ul>
      )}
      {website && (
        <a className="poi-services__link" href={website} target="_blank" rel="noopener noreferrer">
          {t("services.website")}
          <NewTabHint />
        </a>
      )}
    </>
  );
}
