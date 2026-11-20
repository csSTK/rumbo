import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../shared/api/apiFetch";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import { placeSearchQuery, type PlaceResult } from "./api";
import "./create-trip-sheet.css";

/** The origin field's state: the id to save (null clears it), the picked search result (cached on save) and the box text. */
export interface OriginValue {
  id: string | null;
  place: PlaceResult | null;
  text: string;
}

/** True when text was typed but no result picked: the form must not save that. */
export const originUnresolved = (v: OriginValue) => v.text.trim() !== "" && v.id === null;

/**
 * "Start and end": optional place search for where the trip starts and ends (home). Any place, not
 * only cities. Searching needs a connection; clearing works offline. Controlled by the form.
 */
export function OriginField({
  value,
  onChange,
  inputRef,
}: {
  value: OriginValue;
  onChange: (value: OriginValue) => void;
  inputRef?: React.Ref<HTMLInputElement>;
}) {
  const { t } = useTranslation("trips");
  const online = useOnlineStatus();
  const id = useId();
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQ(value.text.trim()), 250);
    return () => clearTimeout(timer);
  }, [value.text]);
  const searching = online && value.id === null && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, null), enabled: searching });
  const error =
    searching && results.isError
      ? results.error instanceof ApiError && results.error.status === 503
        ? t("edit.searchNotConfigured")
        : t("form.searchFailed")
      : null;

  return (
    <>
      <label className="sheet__label" htmlFor={id}>
        {t("origin.label")}
      </label>
      <div className="sheet__destination">
        <input
          ref={inputRef}
          id={id}
          type="search"
          className="sheet__input"
          placeholder={t("origin.placeholder")}
          autoComplete="off"
          disabled={!online}
          value={value.text}
          onChange={(e) => onChange({ id: null, place: null, text: e.target.value })}
        />
        {(value.id || value.text) && (
          <button
            type="button"
            className="sheet__button sheet__button--quiet"
            aria-label={t("origin.clearLabel")}
            onClick={() => onChange({ id: null, place: null, text: "" })}
          >
            {t("edit.clear")}
          </button>
        )}
      </div>
      <p className="sheet__text">{t("origin.hint")}</p>
      {error && (
        <p role="alert" className="sheet__notice">
          {error}
        </p>
      )}
      {searching && results.data?.length === 0 && <p className="sheet__text">{t("form.noPlaces")}</p>}
      {searching && results.data && results.data.length > 0 && (
        <ul className="sheet__results">
          {results.data.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="sheet__result"
                onClick={() => onChange({ id: p.id, place: p, text: p.name })}
              >
                <span className="sheet__result-name">{p.name}</span>
                <span className="sheet__result-meta">{p.address ?? p.country_code}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
