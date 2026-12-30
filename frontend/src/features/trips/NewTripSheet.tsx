import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiError } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";
import { syncEngine } from "../../shared/offline/instance";
import { meQuery } from "../auth/api";
import { templatesQuery, type TripTemplate } from "../templates/api";
import { NewTripFromSourceSheet } from "../templates/NewTripFromSourceSheet";
import { TemplatePicker } from "../templates/TemplatePicker";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import { useDesktopLayout } from "../../shared/styles/layout";
import { useDialogFocus } from "../../shared/ui/useDialogFocus";
import type { MapMarker } from "../map/TripMap";
import LazyTripMap from "../map/LazyTripMap";
import { OriginField, originUnresolved, type OriginValue } from "./OriginField";
import { placeSearchQuery, STYLE_LABEL, type PlaceResult, type TravelStyle } from "./api";
import {
  exceedsDayCap,
  MAX_GENERATED_DAYS,
  writeCreateTripWithDestination,
  writeCreateTripWithStays,
  type NewCity,
} from "./local";
import "./create-trip-sheet.css";
import "./new-trip-sheet.css";

const STYLES = Object.keys(STYLE_LABEL) as TravelStyle[];

const MAX_TITLE = 200;

/** "A", "A & B", "A, B & C"; with too many cities "A, B & 3 more", always within the backend title limit. */
function joinCityNames(names: string[], more: (count: number) => string): string {
  const join = (list: string[]) =>
    list.length <= 2 ? list.join(" & ") : `${list.slice(0, -1).join(", ")} & ${list[list.length - 1]}`;
  const full = join(names);
  if (full.length <= MAX_TITLE) return full;
  for (let keep = names.length - 1; keep >= 1; keep--) {
    const title = `${names.slice(0, keep).join(", ")} & ${more(names.length - keep)}`;
    if (title.length <= MAX_TITLE) return title;
  }
  return names[0].slice(0, MAX_TITLE);
}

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
  onCreated: (tripId: string, options?: { importPlan: true }) => void;
}) {
  const { t } = useTranslation("trips");
  const { t: tt } = useTranslation("templates");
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
  /** City trips: cities after the first (each with nights), and the first city's nights once there are several. */
  const [extra, setExtra] = useState<NewCity[]>([]);
  const [firstNights, setFirstNights] = useState(1);
  const [adding, setAdding] = useState(false);
  const [addText, setAddText] = useState("");
  const [addQ, setAddQ] = useState("");
  const [origin, setOrigin] = useState<OriginValue>({ id: null, place: null, text: "" });
  const [problem, setProblem] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [importSyncFailed, setImportSyncFailed] = useState(false);
  /** Created once, so a retry after a failed write reuses it. */
  const [tripId] = useState(() => crypto.randomUUID());
  /** Set once the trip is in the local store: a retry then only syncs and never writes days, stops or stays again, and the form is locked. */
  const [written, setWritten] = useState(false);
  const writtenRef = useRef(false);
  const lockRef = useRef<HTMLFieldSetElement>(null);
  const syncAlertRef = useRef<HTMLParagraphElement>(null);
  const syncAlertId = useId();

  useEffect(() => {
    // A control that just got locked must not keep the focus.
    if (written && importSyncFailed && lockRef.current?.contains(document.activeElement)) syncAlertRef.current?.focus();
  }, [written, importSyncFailed]);

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);

  useEffect(() => {
    const t = setTimeout(() => setAddQ(addText.trim()), 250);
    return () => clearTimeout(t);
  }, [addText]);

  const scope = style === "backpacking" ? "settlement" : null;
  const several = style === "city_trip" || style === "backpacking";
  const multi = several && !!place && extra.length > 0;
  const cities: NewCity[] = useMemo(
    () => (multi && place ? [{ place, nights: firstNights }, ...extra] : []),
    [multi, place, firstNights, extra],
  );
  const totalNights = cities.reduce((sum, c) => sum + c.nights, 0);
  const atCap = totalNights >= MAX_GENERATED_DAYS;
  const home = useQuery(meQuery).data?.home_currency;
  const templates = useQuery(templatesQuery()).data;
  const [picking, setPicking] = useState(false);
  const [using, setUsing] = useState<TripTemplate | null>(null);
  const addEnabled = online && adding && addQ.length >= 2;
  const addResults = useQuery({ ...placeSearchQuery(addQ, null, null, scope), enabled: addEnabled });

  function setNights(index: number, nights: number) {
    if (index === 0) setFirstNights(nights);
    else setExtra((list) => list.map((c, i) => (i === index - 1 ? { ...c, nights } : c)));
  }

  function resetCities() {
    setExtra([]);
    setFirstNights(1);
    setAdding(false);
    setAddText("");
    setAddQ("");
  }

  const picked = new Set([place?.id, ...extra.map((c) => c.place.id)]);

  function addCity(p: PlaceResult) {
    if (picked.has(p.id)) return;
    if (cities.length === 0) setFirstNights(1);
    setExtra((list) => [...list, { place: p, nights: 1 }]);
    setAdding(false);
    setAddText("");
    setAddQ("");
  }

  const enabled = online && !place && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, null, null, scope), enabled });

  const markers = useMemo<MapMarker[]>(() => {
    const home: MapMarker[] = origin.place
      ? [{ id: `home-${origin.place.id}`, name: t("origin.marker", { place: origin.place.name }), lngLat: [origin.place.longitude, origin.place.latitude], destination: false, home: true }]
      : [];
    if (!place) return home;
    const list = multi ? cities.map((c) => c.place) : [place];
    return [
      ...list.map((p, i) => ({ id: p.id, name: p.name, lngLat: [p.longitude, p.latitude] as [number, number], destination: i === 0 })),
      ...home,
    ];
  }, [place, multi, cities, origin.place, t]);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    create(false);
  }

  /** Creates the trip; with `importPlan` the trip page then opens the import sheet instead of Quick setup. */
  function create(importPlan: boolean) {
    if (start && end && end < start)
      return setProblem(t("form.endBeforeStart"));
    if (saving) return;
    if (originUnresolved(origin)) return setProblem(t("origin.pickPlace"));
    setProblem(null);
    setFailed(false);
    setImportSyncFailed(false);
    setSaving(true);
    const id = tripId;
    const body = {
      id,
      title: multi ? joinCityNames(
            cities.map((c) => c.place.name),
            (count) => t("new.moreCities", { count }),
          ) : (place?.name.slice(0, MAX_TITLE) ?? t("new.defaultTitle")),
      start_date: start || null,
      end_date: multi ? null : end || null,
      travel_style: style,
      vehicle_profile: null,
      daily_budget_minor: null,
      daily_budget_currency: null,
      ...(home ? { currency: home } : {}),
    };
    (writtenRef.current
      ? Promise.resolve()
      : multi
        ? writeCreateTripWithStays(db, body, cities, origin.place)
        : writeCreateTripWithDestination(db, body, place, origin.place)
    ).then(
      async () => {
        writtenRef.current = true;
        setWritten(true);
        if (!importPlan) return onCreated(id);
        // The import runs on the server, so the new trip has to be there first; a failed sync
        // leaves the trip on this device and the import sheet reports what it gets.
        const outcome = await syncEngine.syncNow().catch(() => "retry" as const);
        if (outcome !== "ok") {
          setImportSyncFailed(true);
          setSaving(false);
          return;
        }
        onCreated(id, { importPlan: true });
      },
      () => {
        setFailed(true);
        setSaving(false);
      },
    );
  }

  const searchError =
    enabled && results.isError
      ? results.error instanceof ApiError && results.error.status === 503
        ? t("new.searchNotConfigured")
        : t("form.searchFailed")
      : null;
  const message =
    problem ?? (failed ? t("form.saveFailed") : null);

  return (
    <div className="new-trip" data-layout={desktop ? "desktop" : "phone"}>
      <LazyTripMap markers={markers} />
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
          {t("new.title")}
        </h2>

        {templates && templates.length > 0 && (
          <button type="button" className="sheet__button sheet__button--quiet" disabled={written} onClick={() => setPicking(true)}>
            {tt("picker.entry")}
          </button>
        )}
        <button
          type="button"
          className="sheet__button sheet__button--quiet"
          disabled={!online || saving}
          onClick={() => create(true)}
        >
          {t("new.importPlan")}
        </button>
        {!online && <p className="sheet__text">{t("page.importPlanOffline")}</p>}
        {importSyncFailed && (
          <p ref={syncAlertRef} id={syncAlertId} tabIndex={-1} role="alert" className="sheet__notice">
            {t("new.importSyncFailed")}
          </p>
        )}

        <fieldset
          ref={lockRef}
          className="new-trip__lock"
          disabled={written}
          aria-describedby={written && importSyncFailed ? syncAlertId : undefined}
        >
        <div className="new-trip__search">
          <input
            ref={searchRef}
            id={searchId}
            type="search"
            className="sheet__input"
            aria-label={t("new.title")}
            placeholder={t("form.searchPlaceholder")}
            autoComplete="off"
            disabled={!online}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (place) {
                setPlace(null);
                resetCities();
              }
            }}
          />
          {!online && <p className="sheet__text">{t("form.needsConnection")}</p>}
          {searchError && (
            <p role="alert" className="sheet__notice">
              {searchError}
            </p>
          )}
          {place && style === "city_trip" && (
            <p className="sheet__text">{t("new.cityHint", { place: place.name })}</p>
          )}
          {enabled && results.data?.length === 0 && <p className="sheet__text">{t("form.noPlaces")}</p>}
          {enabled && results.data && results.data.length > 0 && (
            <ResultList
              places={results.data}
              onPick={(p) => {
                setPlace(p);
                setText(p.name);
              }}
            />
          )}
        </div>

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
                onChange={() => {
                  setStyle(s);
                  if (s !== "city_trip" && s !== "backpacking") resetCities();
                }}
              />
              <span className="sheet__segment-label">{STYLE_LABEL[s]}</span>
            </label>
          ))}
        </fieldset>

        {several && place && (
          <div className="new-trip__cities">
            {multi && (
              <ol className="new-trip__city-list" aria-label={t(style === "city_trip" ? "new.cities" : "new.places")}>
                {cities.map((c, i) => (
                  <li key={c.place.id} className="new-trip__city">
                    <span className="new-trip__city-name">{c.place.name}</span>
                    <div className="new-trip__stepper" role="group" aria-label={t("new.nightsIn", { place: c.place.name })}>
                      <button
                        type="button"
                        className="new-trip__step"
                        aria-label={t("new.fewerNights", { place: c.place.name })}
                        disabled={c.nights <= 1}
                        onClick={() => setNights(i, c.nights - 1)}
                      >
                        −
                      </button>
                      <span className="new-trip__nights">{t("new.nights", { count: c.nights })}</span>
                      <button
                        type="button"
                        className="new-trip__step"
                        aria-label={t("new.moreNights", { place: c.place.name })}
                        disabled={atCap}
                        onClick={() => setNights(i, c.nights + 1)}
                      >
                        +
                      </button>
                    </div>
                    {i > 0 && (
                      <button
                        type="button"
                        className="new-trip__step"
                        aria-label={t("new.removeCity", { place: c.place.name })}
                        onClick={() => setExtra((list) => list.filter((_, j) => j !== i - 1))}
                      >
                        ×
                      </button>
                    )}
                  </li>
                ))}
              </ol>
            )}
            {adding ? (
              <>
                <input
                  type="search"
                  className="sheet__input"
                  aria-label={t(style === "city_trip" ? "new.addCity" : "new.addPlace")}
                  placeholder={t("form.searchPlaceholder")}
                  autoComplete="off"
                  autoFocus
                  disabled={!online}
                  value={addText}
                  onChange={(e) => setAddText(e.target.value)}
                />
                {addEnabled && addResults.data && addResults.data.every((p) => picked.has(p.id)) && <p className="sheet__text">{t("form.noPlaces")}</p>}
                {addEnabled && addResults.isError && (
                  <p role="alert" className="sheet__notice">
                    {t("form.searchFailed")}
                  </p>
                )}
                {addEnabled && addResults.data && addResults.data.some((p) => !picked.has(p.id)) && (
                  <ResultList places={addResults.data.filter((p) => !picked.has(p.id))} onPick={addCity} />
                )}
              </>
            ) : (
              <button
                type="button"
                className="sheet__button sheet__button--quiet"
                disabled={!online || (multi && atCap)}
                onClick={() => setAdding(true)}
              >
                {t(style === "city_trip" ? "new.addCity" : "new.addPlace")}
              </button>
            )}
            {multi && <p className="sheet__text">{t("new.totalNights", { count: totalNights })}</p>}
          </div>
        )}

        <OriginField value={origin} onChange={setOrigin} />

        <div className="sheet__row">
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="new-trip-from">
              {t("new.from")}
            </label>
            <input
              id="new-trip-from"
              className="sheet__input"
              type="date"
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          </div>
          {!multi && (
            <div className="sheet__field">
              <label className="sheet__label" htmlFor="new-trip-to">
                {t("new.to")}
              </label>
              <input
                id="new-trip-to"
                className="sheet__input"
                type="date"
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </div>
          )}
        </div>

        {!multi && exceedsDayCap(start, end) && (
          <p className="sheet__text">{t("form.dayCapHint", { max: MAX_GENERATED_DAYS })}</p>
        )}

        <p className="sheet__text">{t("new.later")}</p>
        </fieldset>

        {message && (
          <p role="alert" className="sheet__notice">
            {message}
          </p>
        )}

        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t("form.cancel")}
          </button>
          <button type="submit" className="sheet__button" disabled={saving}>
            {t("new.create")}
          </button>
        </div>
      </form>
      {/* Outside the form: a portalled sheet's submit would bubble through React to this form. */}
      {picking && !using && templates && (
        <TemplatePicker
          templates={templates}
          onClose={() => setPicking(false)}
          onPick={(template) => setUsing(template)}
        />
      )}
      {using && (
        <NewTripFromSourceSheet
          source={{ kind: "template", id: using.id, title: using.title }}
          onClose={() => setUsing(null)}
          // The sheet opens the trip itself; closing here would run Back against that navigation.
          replaceEntry
        />
      )}
    </div>
  );
}

function ResultList({ places, onPick }: { places: PlaceResult[]; onPick: (p: PlaceResult) => void }) {
  return (
    <ul className="new-trip__results">
      {places.map((p) => (
        <li key={p.id}>
          <button type="button" className="new-trip__result" onClick={() => onPick(p)}>
            <span className="new-trip__result-name">{p.name}</span>
            <span className="new-trip__result-meta">{p.address ?? p.country_code}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
