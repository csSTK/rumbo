import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { ApiError } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { type PlaceResult, placeSearchQuery } from "../api";
import { PlusIcon } from "./icons";

interface Props {
  near: [number, number] | null;
  onPick: (place: PlaceResult) => void;
  /** Collects the result as a candidate for a vote (editors). */
  onAddToVote?: (place: PlaceResult) => void;
}

/** Search a place and add it to the day. */
export function AddStop({ near, onPick, onAddToVote }: Props) {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const id = useId();
  const online = useOnlineStatus();

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);

  const enabled = online && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, near), enabled });

  return (
    <div className="add-stop">
      <label htmlFor={id} className="add-stop__label">
        Add a stop
      </label>
      <input
        id={id}
        type="search"
        className="add-stop__input"
        aria-label="Search places"
        placeholder="Search a place"
        value={text}
        onChange={(e) => setText(e.target.value)}
        autoComplete="off"
        disabled={!online}
      />
      {!online && <p className="day-sheet__hint">Place search needs a connection.</p>}
      {enabled && results.isError && (
        <p role="alert" className="day-sheet__notice">
          {results.error instanceof ApiError && results.error.status === 503
            ? "Place search is not set up."
            : "Place search failed."}
        </p>
      )}
      {enabled && results.data?.length === 0 && <p className="day-sheet__hint">No places found.</p>}
      <div className="add-stop__results">
        {enabled &&
          results.data?.map((p) => (
            <div key={p.id} className="add-stop__row">
              <button
                type="button"
                className="add-stop__result"
                aria-label={`Add ${p.name}`}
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
                  aria-label={`Add ${p.name} to vote`}
                  onClick={() => onAddToVote(p)}
                >
                  Add to vote
                </button>
              )}
            </div>
          ))}
      </div>
    </div>
  );
}
