import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import { placeSearchQuery, type PlaceBrief, type PlaceResult } from "../trips/api";

export interface PlaceValue {
  id: string;
  name: string;
  timezone: string | null;
  /** The searched result (cached locally on save); null for a place already on this device. */
  result: PlaceResult | null;
}

export const fromBrief = (p: PlaceBrief | null): PlaceValue | null => (p ? { id: p.id, name: p.name, timezone: p.timezone, result: null } : null);

/** Where the pickers are shown: in a sheet (Add transport) or in the booking form; each host styles its own classes. */
export type PlacesVariant = "sheet" | "form";

const CLASSES: Record<PlacesVariant, Record<"field" | "label" | "input" | "chosen" | "name" | "change" | "text" | "notice" | "results" | "result" | "resultName" | "resultMeta", string>> = {
  sheet: {
    field: "sheet__field", label: "sheet__label", input: "sheet__input", chosen: "sheet__destination", name: "sheet__text transport-add__place",
    change: "sheet__button sheet__button--quiet", text: "sheet__text", notice: "sheet__notice", results: "sheet__results", result: "sheet__result",
    resultName: "sheet__result-name", resultMeta: "sheet__result-meta",
  },
  form: {
    field: "booking-form__place", label: "booking-form__place-label", input: "booking-form__place-input", chosen: "booking-form__place-chosen",
    name: "booking-form__place-name", change: "bookings__button bookings__button--quiet", text: "bookings__hint", notice: "bookings__notice",
    results: "booking-form__place-results", result: "booking-form__place-result", resultName: "booking-form__place-name", resultMeta: "bookings__hint",
  },
};

/** One end: the chosen place with a Change button, or a search box with results (needs a connection). */
export function PlaceField({ label, value, onChange, variant = "sheet" }: { label: string; value: PlaceValue | null; onChange: (v: PlaceValue | null) => void; variant?: PlacesVariant }) {
  const { t } = useTranslation("day");
  const online = useOnlineStatus();
  const id = useId();
  const c = CLASSES[variant];
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);
  const searching = online && !value && q.length >= 2;
  const results = useQuery({ ...placeSearchQuery(q, null), enabled: searching });

  if (value) {
    return (
      <div className={c.field}>
        <span className={c.label}>{label}</span>
        <div className={c.chosen} role="group" aria-label={label}>
          <span className={c.name}>{value.name}</span>
          <button type="button" className={c.change} aria-label={t("addTransport.change", { field: label })} onClick={() => onChange(null)}>
            {t("addTransport.changeAction")}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className={c.field}>
      <label className={c.label} htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type="search"
        className={c.input}
        placeholder={t("addTransport.placePlaceholder")}
        autoComplete="off"
        disabled={!online}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {!online && <p className={c.text}>{t("addTransport.needsConnection")}</p>}
      {searching && results.isError && (
        <p role="alert" className={c.notice}>
          {t("addTransport.searchFailed")}
        </p>
      )}
      {searching && results.data?.length === 0 && <p className={c.text}>{t("addTransport.noPlaces")}</p>}
      {searching && results.data && results.data.length > 0 && (
        <ul className={c.results}>
          {results.data.map((p) => (
            <li key={p.id}>
              <button type="button" className={c.result} onClick={() => onChange({ id: p.id, name: p.name, timezone: p.timezone, result: p })}>
                <span className={c.resultName}>{p.name}</span>
                <span className={c.resultMeta}>{p.address ?? p.country_code}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The From and To of a transport booking: two place pickers (shared by Add transport and the booking form). */
export function TransportPlaces({ from, to, onFrom, onTo, variant = "sheet" }: { from: PlaceValue | null; to: PlaceValue | null; onFrom: (v: PlaceValue | null) => void; onTo: (v: PlaceValue | null) => void; variant?: PlacesVariant }) {
  const { t } = useTranslation("day");
  return (
    <>
      <PlaceField label={t("addTransport.from")} value={from} onChange={onFrom} variant={variant} />
      <PlaceField label={t("addTransport.to")} value={to} onChange={onTo} variant={variant} />
    </>
  );
}
