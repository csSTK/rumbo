import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { type Bbox, type PlaceResult, placeSearchQuery } from "../api";
import { PlusIcon } from "./icons";

interface Props {
  near: [number, number] | null;
  /** Bounding box of the anchor's area; the search is biased to it when present. */
  bbox?: Bbox | null;
  onPick: (place: PlaceResult) => void;
  /** Collects the result as a candidate for a vote (editors). */
  onAddToVote?: (place: PlaceResult) => void;
}

/** Search a place and add it to the day. */
export function AddStop({ near, bbox = null, onPick, onAddToVote }: Props) {
  const { t } = useTranslation("day");
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const id = useId();
  const online = useOnlineStatus();

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);

  const enabled = online && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, near, bbox), enabled });

  return (
    <div className="add-stop">
      <label htmlFor={id} className="add-stop__label">
        {t("add.label")}
      </label>
      <input
        id={id}
        type="search"
        className="add-stop__input"
        aria-label={t("add.search")}
        placeholder={t("add.placeholder")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        autoComplete="off"
        disabled={!online}
      />
      {!online && <p className="day-sheet__hint">{t("add.needsConnection")}</p>}
      {enabled && results.isError && (
        <p role="alert" className="day-sheet__notice">
          {results.error instanceof ApiError && results.error.status === 503
            ? t("add.notSetUp")
            : t("add.failed")}
        </p>
      )}
      {enabled && results.data?.length === 0 && <p className="day-sheet__hint">{t("add.noPlaces")}</p>}
      <div className="add-stop__results">
        {enabled &&
          results.data?.map((p) => (
            <div key={p.id} className="add-stop__row">
              <button
                type="button"
                className="add-stop__result"
                aria-label={t("add.addPlace", { name: p.name })}
                onClick={() => {
                  onPick(p);
                  setText("");
                  setQ("");
                }}
              >
                <span className="stop-row__text">
                  <span className="stop-row__name">{p.name}</span>
                  <span className="stop-row__meta">{p.address ?? p.country_code}</span>
                </span>
                <PlusIcon />
              </button>
              {onAddToVote && (
                <button
                  type="button"
                  className="day-sheet__text-button"
                  aria-label={t("add.addToVoteLabel", { name: p.name })}
                  onClick={() => onAddToVote(p)}
                >
                  {t("add.addToVote")}
                </button>
              )}
            </div>
          ))}
      </div>
    </div>
  );
}
