import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  STOP_KIND_LABEL,
  STOP_KINDS,
  type Stop,
  type StopKind,
  type StopPatch,
} from "../api";
import { StopHours } from "../hours/StopHours";
import { OpenConfirmation } from "../hours/OpenConfirmation";
import { PrivateNote } from "../../notes/PrivateNote";
import { ChevronLeftIcon, TrashIcon } from "./icons";
import { timeLabel } from "./StopRow";

interface Props {
  tripId: string;
  /** The date of the stop's day (YYYY-MM-DD); null without trip dates. */
  date?: string | null;
  stop: Stop;
  canEdit: boolean;
  onBack: () => void;
  onSave: (body: StopPatch) => void;
  onRemove: () => void;
  /** Moves focus to the heading (e.g. after the assistant opened this stop); `onFocused` follows once it has it. */
  focus?: boolean;
  onFocused?: () => void;
}

/** Place, kind, times and notes of one stop; editors can edit or remove it. */
export function StopDetail({ tripId, date, stop, canEdit, onBack, onSave, onRemove, focus, onFocused }: Props) {
  const { t } = useTranslation("day");
  const heading = useRef<HTMLHeadingElement>(null);
  const root = useRef<HTMLElement>(null);
  // Opening a stop replaces the timeline in the same scroll container: bring the detail into view and focus its title.
  useEffect(() => {
    const el = root.current;
    if (el && typeof el.scrollIntoView === "function") {
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
    }
    heading.current?.focus({ preventScroll: true });
    // Once per opened stop (the component is keyed by the stop).
  }, []);
  useEffect(() => {
    if (!focus || !heading.current) return;
    heading.current.focus({ preventScroll: true });
    onFocused?.();
    // Once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<StopKind>(stop.kind as StopKind);
  const [arrival, setArrival] = useState("");
  const [departure, setDeparture] = useState("");
  const [notes, setNotes] = useState("");
  // The stored values the form was filled from: only fields the user changed are sent.
  const base = useRef<{ kind: StopKind; arrival: string; departure: string; notes: string } | null>(null);

  function startEdit() {
    const b = {
      kind: stop.kind as StopKind,
      arrival: timeLabel(stop.planned_arrival) ?? "",
      departure: timeLabel(stop.planned_departure) ?? "",
      notes: stop.notes ?? "",
    };
    base.current = b;
    setKind(b.kind);
    setArrival(b.arrival);
    setDeparture(b.departure);
    setNotes(b.notes);
    setEditing(true);
  }

  function save(e: React.FormEvent) {
    e.preventDefault();
    const b = base.current;
    const patch: StopPatch = {};
    if (!b || kind !== b.kind) patch.kind = kind;
    if (!b || arrival !== b.arrival) patch.planned_arrival = arrival || null;
    if (!b || departure !== b.departure) patch.planned_departure = departure || null;
    if (!b || notes !== b.notes) patch.notes = notes.trim() || null;
    if (Object.keys(patch).length > 0) onSave(patch);
    setEditing(false);
  }

  // A departure earlier than the arrival means the next day (22:00 – 01:00).
  const endsNextDay = (a: string | null, d: string | null) => Boolean(a && d && d.slice(0, 5) < a.slice(0, 5));
  const nextDayHint = endsNextDay(arrival, departure);
  const times =
    [timeLabel(stop.planned_arrival), timeLabel(stop.planned_departure)].filter(Boolean).join(" – ") +
    (endsNextDay(stop.planned_arrival, stop.planned_departure) ? ` ${t("detail.nextDay")}` : "");

  return (
    <section ref={root} className="stop-detail" aria-label={t("detail.label")}>
      <button type="button" className="day-sheet__text-button" onClick={onBack}>
        <ChevronLeftIcon />
        <span>{t("detail.back")}</span>
      </button>
      <h2 ref={heading} tabIndex={-1} className="stop-detail__title">
        {stop.place.name}
      </h2>
      <p className="stop-detail__meta">{stop.place.country_code}</p>

      {editing ? (
        <form className="stop-detail__form" onSubmit={save}>
          <label className="stop-detail__field">
            <span>{t("detail.kind")}</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as StopKind)}>
              {STOP_KINDS.map((k) => (
                <option key={k} value={k}>
                  {STOP_KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="stop-detail__field">
            <span>{t("detail.arrival")}</span>
            <input type="time" value={arrival} onChange={(e) => setArrival(e.target.value)} />
          </label>
          <label className="stop-detail__field">
            <span>{t("detail.departure")}</span>
            <input
              type="time"
              value={departure}
              aria-describedby={nextDayHint ? "stop-detail-next-day" : undefined}
              onChange={(e) => setDeparture(e.target.value)}
            />
          </label>
          <p id="stop-detail-next-day" className="stop-detail__hint" role="status">
            {nextDayHint ? t("detail.endsNextDay") : null}
          </p>
          <label className="stop-detail__field">
            <span>{t("detail.notes")}</span>
            <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
          <div className="stop-detail__actions">
            <button type="submit" className="day-sheet__primary">
              {t("detail.save")}
            </button>
            <button type="button" className="day-sheet__secondary" onClick={() => setEditing(false)}>
              {t("detail.cancel")}
            </button>
          </div>
        </form>
      ) : (
        <>
          <dl className="stop-detail__list">
            <dt>{t("detail.kind")}</dt>
            <dd>{STOP_KIND_LABEL[stop.kind as StopKind] ?? stop.kind}</dd>
            <dt>{t("hours:label")}</dt>
            <dd>
              <StopHours tripId={tripId} name={stop.place.name} rule={stop.place.opening_hours} date={date ?? null} />
              <OpenConfirmation stop={stop} date={date ?? null} canEdit={canEdit} onChange={(value) => onSave({ hours_confirmed_for: value })} />
            </dd>
            {times && (
              <>
                <dt>{t("detail.time")}</dt>
                <dd>{times}</dd>
              </>
            )}
            {stop.duration_minutes !== null && (
              <>
                <dt>{t("detail.duration")}</dt>
                <dd>{t("stop.minutes", { count: stop.duration_minutes })}</dd>
              </>
            )}
            {stop.notes && (
              <>
                <dt>{t("detail.notes")}</dt>
                <dd>{stop.notes}</dd>
              </>
            )}
          </dl>
          {canEdit && (
            <div className="stop-detail__actions">
              <button type="button" className="day-sheet__primary" onClick={startEdit}>
                {t("detail.edit")}
              </button>
              <button type="button" className="day-sheet__danger" onClick={onRemove}>
                <TrashIcon />
                <span>{t("detail.remove")}</span>
              </button>
            </div>
          )}
        </>
      )}
      <PrivateNote key={stop.id} tripId={tripId} target={{ kind: "stop", id: stop.id }} />
    </section>
  );
}
