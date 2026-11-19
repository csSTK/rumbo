import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { anyErrorText } from "../../../shared/api/errorText";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { Sheet } from "../../../shared/ui/Sheet";
import { accommodationSearchQuery, type AccommodationResult, type Bbox, type Day, type Lodging, type PlaceResult } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { LodgingEdit } from "../local";
import "../create-trip-sheet.css";
import "./day.css";

/** What the picker does: add a lodging (search, then nights), change a place (search only) or change the nights (no search). */
export type LodgingPickerMode = "add" | "place" | "nights";

interface Props {
  mode: LodgingPickerMode;
  /** All days of the trip in order. */
  days: Day[];
  lodgings: Lodging[];
  /** The lodging being changed (modes place and nights). */
  lodging?: Lodging;
  /** The nights preselected when adding: first and last day id. */
  defaults: { first: string; last: string };
  /** Search centre: the day's stay place, else its last stop, else the trip destination. */
  near: [number, number] | null;
  /** City trips only: the stay place's area. */
  bbox: Bbox | null;
  onAdd: (place: PlaceResult, dayIds: string[]) => void;
  onUpdate: (lodgingId: string, edit: LodgingEdit) => void;
  onClose: () => void;
}

const KINDS = ["hotel", "hostel", "guest_house", "camp_site", "caravan_site", "motel", "apartment", "chalet", "address"];

/** The two-step picker: find the place by name, then choose the consecutive nights it covers. */
export function LodgingPicker({ mode, days, lodgings, lodging, defaults, near, bbox, onAdd, onUpdate, onClose }: Props) {
  const { t } = useTranslation("day");
  const [picked, setPicked] = useState<AccommodationResult | null>(null);
  const [first, setFirst] = useState(lodging && mode === "nights" ? lodging.days[0].id : defaults.first);
  const [last, setLast] = useState(lodging && mode === "nights" ? lodging.days[lodging.days.length - 1].id : defaults.last);
  const [asking, setAsking] = useState(false);
  const searching = mode !== "nights" && picked === null;
  const index = (id: string) => days.findIndex((d) => d.id === id);
  const range = days.slice(index(first), index(last) + 1);
  const owner = (d: Day) => (d.lodging_id && d.lodging_id !== lodging?.id ? lodgings.find((l) => l.id === d.lodging_id) : undefined);
  const taken = range.flatMap((d) => {
    const l = owner(d);
    return l ? [{ day: d, place: l.place.name }] : [];
  });

  function save() {
    const dayIds = range.map((d) => d.id);
    if (mode === "add" && picked) onAdd(picked, dayIds);
    else if (lodging) onUpdate(lodging.id, { dayIds });
    onClose();
  }

  function pick(place: AccommodationResult) {
    if (mode === "place" && lodging) {
      onUpdate(lodging.id, { place });
      onClose();
    } else setPicked(place);
  }

  return createPortal(
    <>
      <Sheet label={mode === "nights" ? t("lodging.nightsTitle") : t("lodging.title")} onClose={onClose}>
        <h2 className="sheet__title">{mode === "nights" ? t("lodging.nightsTitle") : t("lodging.title")}</h2>
        {searching ? (
          <Search near={near} bbox={bbox} onPick={pick} />
        ) : (
          <div className="lodging-picker__nights">
            {picked && <p className="lodging-picker__chosen">{picked.name}</p>}
            {!picked && lodging && <p className="lodging-picker__chosen">{lodging.place.name}</p>}
            <div className="stay__add">
              <label className="lodging-picker__field">
                <span className="add-stop__label">{t("lodging.first")}</span>
                <select
                  className="add-stop__input"
                  value={first}
                  onChange={(e) => {
                    setFirst(e.target.value);
                    if (index(e.target.value) > index(last)) setLast(e.target.value);
                  }}
                >
                  {days.map((d, i) => (
                    <option key={d.id} value={d.id}>
                      {t("sheet.day", { n: i + 1 })}
                    </option>
                  ))}
                </select>
              </label>
              <label className="lodging-picker__field">
                <span className="add-stop__label">{t("lodging.last")}</span>
                <select className="add-stop__input" value={last} onChange={(e) => setLast(e.target.value)}>
                  {days.map((d, i) =>
                    i >= index(first) ? (
                      <option key={d.id} value={d.id}>
                        {t("sheet.day", { n: i + 1 })}
                      </option>
                    ) : null,
                  )}
                </select>
              </label>
            </div>
            {taken.map(({ day, place }) => (
              <p key={day.id} className="day-sheet__hint lodging-picker__conflict">
                {t("lodging.sleepsAt", { n: index(day.id) + 1, place })}
              </p>
            ))}
            <div className="sheet__actions">
              <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
                {t("stay.cancel")}
              </button>
              <button type="button" className="sheet__button" onClick={() => (taken.length > 0 ? setAsking(true) : save())}>
                {t("lodging.save")}
              </button>
            </div>
          </div>
        )}
      </Sheet>
      {asking && (
        <ConfirmDialog
          title={t("lodging.moveTitle")}
          message={t("lodging.moveMessage", { places: [...new Set(taken.map((x) => x.place))].join(", ") })}
          confirmLabel={t("lodging.moveConfirm")}
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            save();
          }}
        />
      )}
    </>,
    document.body,
  );
}

function Search({ near, bbox, onPick }: { near: [number, number] | null; bbox: Bbox | null; onPick: (p: AccommodationResult) => void }) {
  const { t } = useTranslation("day");
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const id = useId();
  const online = useOnlineStatus();

  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);

  const enabled = online && near !== null && q.length >= 2;
  const results = useQuery({ ...accommodationSearchQuery(q, near ?? [0, 0], bbox), enabled });
  const failure = (error: unknown) => {
    if (!(error instanceof ApiError)) return anyErrorText(error);
    if (error.status === 503) return t("lodging.notSetUp");
    if (error.status === 429) return t("add.rate");
    return t("lodging.failed");
  };

  return (
    <div className="add-stop">
      <label htmlFor={id} className="add-stop__label">
        {t("lodging.searchLabel")}
      </label>
      <input
        id={id}
        type="search"
        className="add-stop__input"
        placeholder={t("lodging.placeholder")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        autoComplete="off"
        disabled={!online || near === null}
      />
      {!online && <p className="day-sheet__hint">{t("lodging.needsConnection")}</p>}
      {online && near === null && <p className="day-sheet__hint">{t("lodging.needsAnchor")}</p>}
      {enabled && results.isError && (
        <p role="alert" className="day-sheet__notice">
          {failure(results.error)}
        </p>
      )}
      {enabled && results.data?.length === 0 && <p className="day-sheet__hint">{t("lodging.none")}</p>}
      <div className="add-stop__results">
        {enabled &&
          results.data?.map((p) => (
            <button key={p.id} type="button" className="add-stop__result" onClick={() => onPick(p)}>
              <span className="stop-row__text">
                <span className="stop-row__name">{p.name}</span>
                <span className="stop-row__meta">
                  {[KINDS.includes(p.kind) ? t(`lodging.kind.${p.kind}`) : t("lodging.kind.other"), p.address].filter(Boolean).join(" · ")}
                </span>
              </span>
            </button>
          ))}
      </div>
    </div>
  );
}
