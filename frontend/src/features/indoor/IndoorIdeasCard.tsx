import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../shared/api/apiFetch";
import { db } from "../../shared/offline/db";
import { useDesktopLayout } from "../../shared/styles/layout";
import { AsyncListState } from "../../shared/ui/AsyncListState";
import { RowMenu, type RowMenuItem } from "../../shared/ui/RowMenu";
import { flyTo, setPlaceMarkers } from "../assistant/mapChannel";
import { type Day, type StopKind } from "../trips/api";
import { useCanEdit } from "../trips/hooks";
import { useDayEdits } from "../trips/day/useDayEdits";
import { formatDistance } from "../trips/day/stats";
import { CheckIcon, PlusIcon } from "../trips/day/icons";
import { stopKindFromPlace } from "../trips/day/stopKindFromPlace";
import { wishlistSaveStatus } from "../wishlist/saveStatus";
import { writeAddItemOutcome } from "../wishlist/local";
import { formatAsOf, useDayWeather } from "../weather/api";
import { isInRainWindow, isRainyForecast } from "../weather/rainyDay";
import { type IndoorIdea, indoorIdeasQuery } from "./api";
import "./indoor.css";

export interface IndoorIdeasCardProps {
  tripId: string;
  /** The day the ideas are for (Today's day, or Day 1 on the day before the trip). */
  day: Day;
  /** The day's own date (YYYY-MM-DD). */
  dayDate: string;
  /** Today's local date (YYYY-MM-DD); only today and tomorrow are in the rain window. */
  today: string;
  /** Collects a place as a vote candidate; omitted where no vote tray exists (Today), which hides 'Add to vote'. */
  onAddToVote?: (idea: IndoorIdea) => void;
}

/** Kind of the stop an idea becomes: the place-category mapping, plus the indoor categories that are sights. */
function ideaKind(idea: IndoorIdea): StopKind {
  if (idea.category === "aquarium") return "sight";
  return stopKindFromPlace({ category: idea.category });
}

/**
 * 'Rainy day? Indoor ideas': shown only when the day's forecast is rainy and the day is today or tomorrow;
 * renders nothing otherwise (no forecast, a failed weather request, a dry day). The ideas request only runs
 * when the card is shown.
 */
export function IndoorIdeasCard(props: IndoorIdeasCardProps) {
  const weather = useDayWeather(props.tripId, props.day.id);
  if (!isRainyForecast(weather) || !isInRainWindow(props.dayDate, props.today)) return null;
  return <Ideas {...props} />;
}

function Ideas({ tripId, day, onAddToVote }: IndoorIdeasCardProps) {
  const { t } = useTranslation("indoor");
  const canEdit = useCanEdit(tripId);
  const edits = useDayEdits(tripId);
  const desktop = useDesktopLayout();
  const query = useQuery(indoorIdeasQuery(tripId, day.id, true));
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [addedIds, setAddedIds] = useState<ReadonlySet<string>>(new Set());
  const onDay = new Set(day.stops.map((s) => s.place_id));

  const result = query.data;
  const ideas = result?.ideas.ideas ?? [];
  const asOf = result?.asOf ? formatAsOf(result.asOf) : null;
  const error = query.isError ? (query.error instanceof ApiError && query.error.status === 429 ? t("rate") : t("loadFailed")) : null;

  function show(idea: IndoorIdea) {
    const { place } = idea;
    setPlaceMarkers([{ id: place.id, name: place.name, lat: place.latitude, lon: place.longitude }]);
    flyTo({ lat: place.latitude, lon: place.longitude });
  }

  async function add(idea: IndoorIdea) {
    setAddedIds((ids) => new Set(ids).add(idea.place.id));
    const id = await edits.add(day.id, idea.place, ideaKind(idea));
    if (id === undefined) {
      setAddedIds((ids) => {
        const next = new Set(ids);
        next.delete(idea.place.id);
        return next;
      });
      setStatus({ text: t("addFailed", { name: idea.place.name }), error: true });
      return;
    }
    setStatus({ text: t("added", { name: idea.place.name }), error: false });
  }

  async function save(idea: IndoorIdea) {
    const outcome = await wishlistSaveStatus(
      async () => ((await writeAddItemOutcome(db, tripId, idea.place)).already ? "already" : "saved"),
      idea.place.name,
      t,
    );
    setStatus(outcome);
  }

  return (
    <section className="indoor" aria-label={t("title")}>
      <h2 className="indoor__title">{t("title")}</h2>
      {result?.asOf && <p className="indoor__hint">{asOf ? t("outdatedAsOf", { time: asOf }) : t("outdated")}</p>}
      {status && (
        <p role={status.error ? "alert" : "status"} className={status.error ? "indoor__notice" : "indoor__hint"}>
          {status.text}
        </p>
      )}
      <AsyncListState loading={query.isLoading} error={error} onRetry={() => void query.refetch()} />
      {!query.isLoading && !error && result === null && <p className="indoor__hint">{t("offlineNone")}</p>}
      {result && ideas.length === 0 && <p className="indoor__hint">{t("empty")}</p>}
      <ul className="indoor__list">
        {ideas.map((idea) => {
          const { place } = idea;
          const isAdded = addedIds.has(place.id) || onDay.has(place.id);
          const menu: RowMenuItem[] = [];
          if (canEdit) menu.push({ key: "wishlist", label: t("wishlist:saveToWishlist"), onSelect: () => void save(idea) });
          if (canEdit && onAddToVote) menu.push({ key: "vote", label: t("pois:addToVote"), onSelect: () => onAddToVote(idea) });
          const hours = idea.open_today === "open" ? (idea.opening_hours ?? t("openToday")) : t("hoursUnknown");
          const text = (
            <span className="indoor__text">
              <span className="indoor__name">{place.name}</span>
              <span className="indoor__meta">
                {[t(`category.${idea.category}`, { defaultValue: t("category.other") }), formatDistance(idea.distance_m), hours].join(" · ")}
              </span>
            </span>
          );
          return (
            <li key={place.id} className="indoor__item">
              {desktop ? (
                <button type="button" className="indoor__row" aria-label={t("showOnMap", { name: place.name })} onClick={() => show(idea)}>
                  {text}
                </button>
              ) : (
                <Link
                  to="/trips/$tripId"
                  params={{ tripId }}
                  search={{ day: day.id, view: "map" }}
                  className="indoor__row"
                  aria-label={t("showOnMap", { name: place.name })}
                  onClick={() => show(idea)}
                >
                  {text}
                </Link>
              )}
              {canEdit && (
                <button
                  type="button"
                  className="indoor__add"
                  aria-label={isAdded ? t("alreadyAdded", { name: place.name }) : t("addToDay", { name: place.name })}
                  disabled={isAdded}
                  onClick={() => void add(idea)}
                >
                  {isAdded ? <CheckIcon /> : <PlusIcon />}
                </button>
              )}
              {menu.length > 0 && <RowMenu label={t("moreActions", { name: place.name })} items={menu} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
