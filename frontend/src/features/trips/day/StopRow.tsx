import { useRef } from "react";
import type { Stop, StopEta } from "../api";
import { STOP_KIND_LABEL, type StopKind } from "../api";
import { GripIcon, TrashIcon } from "./icons";

export function timeLabel(t: string | null): string | null {
  return t ? t.slice(0, 5) : null;
}

export function stopMeta(stop: Stop): string {
  const parts = [STOP_KIND_LABEL[stop.kind as StopKind] ?? stop.kind];
  if (stop.duration_minutes) parts.push(`${stop.duration_minutes} min`);
  return parts.join(" · ");
}

/** "Arrives ~10:30 · Leaves ~11:30"; `~` marks a computed time, none a fixed one. A stop whose arrival is unknown may still carry a fixed departure. */
export function etaLabel(eta: StopEta): string | null {
  const clock = (t: string | null, fixed: boolean) => (t ? `${fixed ? "" : "~"}${t.slice(0, 5)}` : null);
  const arrival = clock(eta.arrival, eta.arrival_fixed);
  const departure = clock(eta.departure, eta.departure_fixed);
  const parts: string[] = [];
  if (arrival) parts.push(`Arrives ${arrival}${eta.next_day ? " (next day)" : ""}`);
  else if (eta.unknown) parts.push("Arrival unknown");
  if (departure) parts.push(`Leaves ${departure}`);
  return parts.length ? parts.join(" · ") : null;
}

interface Props {
  stop: Stop;
  eta?: StopEta;
  index: number;
  overnight: boolean;
  canEdit: boolean;
  /** Dragging reports the final index; keyboard moves one step. */
  onMove: (to: number) => void;
  onRemove: () => void;
  onOpen: () => void;
  /** Row elements of the whole list, to find the drop index while dragging. */
  rows: React.RefObject<HTMLElement[]>;
  count: number;
}

function centerOf(el: HTMLElement): number {
  const box = el.getBoundingClientRect();
  return box.top + box.height / 2;
}

export function StopRow({ stop, eta, index, overnight, canEdit, onMove, onRemove, onOpen, rows, count }: Props) {
  const item = useRef<HTMLLIElement>(null);
  const drag = useRef<{ startY: number } | null>(null);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowUp" && index > 0) onMove(index - 1);
    else if (e.key === "ArrowDown" && index < count - 1) onMove(index + 1);
    else return;
    e.preventDefault();
  }

  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>) {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { startY: e.clientY };
    item.current?.setAttribute("data-dragging", "");
  }

  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d || !item.current) return;
    // 1:1 with the finger
    item.current.style.transform = `translateY(${e.clientY - d.startY}px)`;
  }

  function finish(e: React.PointerEvent, commit: boolean) {
    const d = drag.current;
    drag.current = null;
    const el = item.current;
    if (!d || !el) return;
    el.removeAttribute("data-dragging");
    el.style.transform = "";
    if (!commit) return;
    const all = rows.current.slice(0, count);
    const own = all.indexOf(el);
    const dragged = centerOf(el) + (e.clientY - d.startY);
    // target index = number of other rows whose centre lies above the dragged row
    const to = all.filter((r, i) => i !== own && centerOf(r) < dragged).length;
    if (to !== own) onMove(to);
  }

  const time = timeLabel(stop.planned_arrival);
  const etaText = eta ? etaLabel(eta) : null;
  return (
    <li
      ref={(el) => {
        if (el) rows.current[index] = el;
      }}
      className="stop-row"
    >
      {canEdit && (
        <button
          type="button"
          className="stop-row__grip"
          aria-label={`Reorder ${stop.place.name}`}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => finish(e, true)}
          onPointerCancel={(e) => finish(e, false)}
        >
          <GripIcon />
        </button>
      )}
      <button
        type="button"
        className="stop-row__main"
        aria-label={`Details for ${stop.place.name}`}
        onClick={onOpen}
      >
        <span className="stop-row__tile" data-overnight={overnight ? "" : undefined}>
          {time ?? index + 1}
        </span>
        <span className="stop-row__text">
          <span className="stop-row__name">{stop.place.name}</span>
          <span className="stop-row__meta">{stopMeta(stop)}</span>
          {etaText && (
            <span className="stop-row__eta" data-unknown={eta?.unknown ? "" : undefined}>
              {etaText}
            </span>
          )}
        </span>
      </button>
      {canEdit && (
        <button
          type="button"
          className="stop-row__remove"
          aria-label={`Remove ${stop.place.name}`}
          onClick={onRemove}
        >
          <TrashIcon />
        </button>
      )}
    </li>
  );
}
