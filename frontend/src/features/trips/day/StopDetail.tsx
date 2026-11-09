import { useState } from "react";
import {
  STOP_KIND_LABEL,
  STOP_KINDS,
  type Stop,
  type StopKind,
  type StopPatch,
} from "../api";
import { ChevronLeftIcon, TrashIcon } from "./icons";
import { timeLabel } from "./StopRow";

interface Props {
  stop: Stop;
  canEdit: boolean;
  onBack: () => void;
  onSave: (body: StopPatch) => void;
  onRemove: () => void;
}

/** Place, kind, times and notes of one stop; editors can edit or remove it. */
export function StopDetail({ stop, canEdit, onBack, onSave, onRemove }: Props) {
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<StopKind>(stop.kind as StopKind);
  const [arrival, setArrival] = useState(timeLabel(stop.planned_arrival) ?? "");
  const [departure, setDeparture] = useState(timeLabel(stop.planned_departure) ?? "");
  const [notes, setNotes] = useState(stop.notes ?? "");

  function save(e: React.FormEvent) {
    e.preventDefault();
    onSave({
      kind,
      planned_arrival: arrival || null,
      planned_departure: departure || null,
      notes: notes.trim() || null,
    });
    setEditing(false);
  }

  const times = [timeLabel(stop.planned_arrival), timeLabel(stop.planned_departure)]
    .filter(Boolean)
    .join(" – ");

  return (
    <section className="stop-detail" aria-label="Stop details">
      <button type="button" className="day-sheet__text-button" onClick={onBack}>
        <ChevronLeftIcon />
        <span>Back to day</span>
      </button>
      <h2 className="stop-detail__title">{stop.place.name}</h2>
      <p className="stop-detail__meta">{stop.place.country_code}</p>

      {editing ? (
        <form className="stop-detail__form" onSubmit={save}>
          <label className="stop-detail__field">
            <span>Kind</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as StopKind)}>
              {STOP_KINDS.map((k) => (
                <option key={k} value={k}>
                  {STOP_KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="stop-detail__field">
            <span>Arrival</span>
            <input type="time" value={arrival} onChange={(e) => setArrival(e.target.value)} />
          </label>
          <label className="stop-detail__field">
            <span>Departure</span>
            <input type="time" value={departure} onChange={(e) => setDeparture(e.target.value)} />
          </label>
          <label className="stop-detail__field">
            <span>Notes</span>
            <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
          <div className="stop-detail__actions">
            <button type="submit" className="day-sheet__primary">
              Save
            </button>
            <button type="button" className="day-sheet__secondary" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <dl className="stop-detail__list">
            <dt>Kind</dt>
            <dd>{STOP_KIND_LABEL[stop.kind as StopKind] ?? stop.kind}</dd>
            {times && (
              <>
                <dt>Time</dt>
                <dd>{times}</dd>
              </>
            )}
            {stop.duration_minutes !== null && (
              <>
                <dt>Duration</dt>
                <dd>{stop.duration_minutes} min</dd>
              </>
            )}
            {stop.notes && (
              <>
                <dt>Notes</dt>
                <dd>{stop.notes}</dd>
              </>
            )}
          </dl>
          {canEdit && (
            <div className="stop-detail__actions">
              <button type="button" className="day-sheet__primary" onClick={() => setEditing(true)}>
                Edit
              </button>
              <button type="button" className="day-sheet__danger" onClick={onRemove}>
                <TrashIcon />
                <span>Remove stop</span>
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
