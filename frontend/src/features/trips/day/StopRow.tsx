import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../../../shared/i18n";
import type { Stop, StopEta } from "../api";
import { STOP_KIND_LABEL, type StopKind } from "../api";
import { etaNextDay } from "../today/pickToday";
import { StopHours } from "../hours/StopHours";
import { GripIcon, TrashIcon } from "./icons";
import { animateSpring } from "./sheetSnap";

const SETTLE_SPRING = { response: 0.35, damping: 0.8 };
/** Longest wait for the reordered list before the drop lands anyway (a refused or lost reorder). */
const LAND_TIMEOUT_MS = 1000;
/** A drop waiting for its reordered list, per list (any row's gesture may have to finish it). */
const landings = new WeakMap<object, { run: (snap: boolean) => void; timer: ReturnType<typeof setTimeout> }>();

export function timeLabel(t: string | null): string | null {
  return t ? t.slice(0, 5) : null;
}

export function stopMeta(stop: Stop): string {
  const parts = [STOP_KIND_LABEL[stop.kind as StopKind] ?? stop.kind];
  if (stop.duration_minutes) parts.push(i18n.t("day:stop.minutes", { count: stop.duration_minutes }));
  return parts.join(" · ");
}

/** "Arrives ~10:30 · Leaves ~11:30"; `~` marks a computed time, none a fixed one. A stop whose arrival is unknown may still carry a fixed departure. */
export function etaLabel(eta: StopEta): string | null {
  const clock = (t: string | null, fixed: boolean) => (t ? `${fixed ? "" : "~"}${t.slice(0, 5)}` : null);
  const arrival = clock(eta.arrival, eta.arrival_fixed);
  const departure = clock(eta.departure, eta.departure_fixed);
  const next = etaNextDay(eta);
  const parts: string[] = [];
  if (arrival) parts.push(i18n.t(next.arrival ? "day:stop.arrivesNextDay" : "day:stop.arrives", { time: arrival }));
  else if (eta.unknown) parts.push(i18n.t("day:stop.arrivalUnknown"));
  if (departure) parts.push(i18n.t(next.departure ? "day:stop.leavesNextDay" : "day:stop.leaves", { time: departure }));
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
  /** Reports a reorder to the list's single live region. */
  onAnnounce: (message: string) => void;
  /** Small secondary label under the meta line (the rainy-day Outdoor hint). */
  hint?: React.ReactNode;
  /** With `date`, shows the place opening hours on the stop date (needs the trip id). */
  tripId?: string;
  date?: string | null;
}

const EDGE_PX = 48;
const SCROLL_STEP_PX = 12;

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

interface DragState {
  startY: number;
  dy: number;
  scroller: HTMLElement | null;
  startScroll: number;
  /** Untransformed row centres and heights at drag start. */
  centers: number[];
  heights: number[];
  gap: number;
  own: number;
  to: number;
  raf: number | null;
  pointerY: number;
  /** The list while it is reordering: marked so the connectors between rows hide until the drop lands. */
  list: HTMLElement | null;
}

export function StopRow({ stop, eta, index, overnight, canEdit, onMove, onRemove, onOpen, rows, count, onAnnounce, tripId, date, hint }: Props) {
  const { t } = useTranslation("day");
  const item = useRef<HTMLLIElement>(null);
  const drag = useRef<DragState | null>(null);
  const settle = useRef<(() => void) | null>(null);

  /** Finishes a drop that waits for the reordered list; `snap` skips the spring (a new gesture starts). */
  function land(snap = false) {
    const l = landings.get(rows);
    if (!l) return;
    landings.delete(rows);
    clearTimeout(l.timer);
    l.run(snap);
  }

  // The reorder arrived: this row has its new index, so the other rows sit in their new slots too.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => land(), [index]);

  // Stop the auto-scroll frame and the settle spring if the row unmounts mid-gesture.
  useEffect(
    () => () => {
      land();
      const d = drag.current;
      if (d?.raf != null) cancelAnimationFrame(d.raf);
      d?.list?.removeAttribute("data-reordering");
      drag.current = null;
      settle.current?.();
    },
    [],
  );

  function announce(to: number) {
    onAnnounce(t("stop.moved", { name: stop.place.name, position: to + 1, count }));
  }

  function onKeyDown(e: React.KeyboardEvent) {
    let to: number;
    if (e.key === "ArrowUp" && index > 0) to = index - 1;
    else if (e.key === "ArrowDown" && index < count - 1) to = index + 1;
    else return;
    e.preventDefault();
    land(true);
    onMove(to);
    announce(to);
  }

  /** Move the dragged row with the pointer (plus scrolled distance) and shift the rows it passes. */
  function update(d: DragState) {
    const el = item.current;
    if (!el || drag.current !== d) return;
    const scrolled = d.scroller ? d.scroller.scrollTop - d.startScroll : 0;
    d.dy = d.pointerY - d.startY + scrolled;
    el.style.transform = `translateY(${d.dy}px)`;
    const dragged = d.centers[d.own] + d.dy;
    d.to = d.centers.filter((c, i) => i !== d.own && c < dragged).length;
    const shift = d.heights[d.own] + d.gap;
    rows.current.slice(0, count).forEach((r, i) => {
      if (i === d.own) return;
      const passed = (i > d.own && i <= d.to) ? -shift : (i < d.own && i >= d.to) ? shift : 0;
      r.style.transform = passed ? `translateY(${passed}px)` : "";
    });
  }

  function autoScroll() {
    const d = drag.current;
    if (!d) return;
    d.raf = null;
    if (!d.scroller) return;
    const box = d.scroller.getBoundingClientRect();
    let step = 0;
    if (d.pointerY < box.top + EDGE_PX) step = -SCROLL_STEP_PX;
    else if (d.pointerY > box.bottom - EDGE_PX) step = SCROLL_STEP_PX;
    if (!step) return;
    d.scroller.scrollTop += step;
    update(d);
    d.raf = requestAnimationFrame(autoScroll);
  }

  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>) {
    const el = item.current;
    if (!el) return;
    // A previous drop still waits for its list: finish it before measuring the rows.
    land(true);
    settle.current?.();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const all = rows.current.slice(0, count);
    const scroller = scrollParent(el);
    const parent = el.parentElement;
    const gap = parent ? parseFloat(getComputedStyle(parent).rowGap) || 0 : 0;
    drag.current = {
      startY: e.clientY,
      pointerY: e.clientY,
      dy: 0,
      scroller,
      startScroll: scroller?.scrollTop ?? 0,
      centers: all.map((r) => {
        const box = r.getBoundingClientRect();
        return box.top + box.height / 2;
      }),
      heights: all.map((r) => r.getBoundingClientRect().height),
      gap,
      own: all.indexOf(el),
      to: all.indexOf(el),
      raf: null,
      list: parent,
    };
    parent?.setAttribute("data-reordering", "");
    el.setAttribute("data-dragging", "");
    all.forEach((r) => {
      if (r !== el) r.setAttribute("data-displacing", "");
    });
  }

  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d) return;
    d.pointerY = e.clientY;
    update(d);
    if (d.raf === null) d.raf = requestAnimationFrame(autoScroll);
  }

  function finish(commit: boolean) {
    const d = drag.current;
    drag.current = null;
    const el = item.current;
    if (!d || !el) return;
    if (d.raf !== null) cancelAnimationFrame(d.raf);
    el.removeAttribute("data-dragging");
    const to = commit ? d.to : d.own;
    const all = rows.current.slice(0, count);
    // Distance the dragged row's layout slot moves; the remainder settles with a spring-like ease.
    let slot = 0;
    for (let i = d.own + 1; i <= to; i++) slot += d.heights[i] + d.gap;
    for (let i = to; i < d.own; i++) slot -= d.heights[i] + d.gap;
    const residual = commit ? d.dy - slot : d.dy;
    settle.current?.();
    const run = (snap: boolean) => {
      // The other rows are in their new slots now; clear their displacement and show the connectors again.
      d.list?.removeAttribute("data-reordering");
      all.forEach((r) => {
        r.removeAttribute("data-displacing");
        if (r !== el) r.style.transform = "";
      });
      settleRow(el, snap ? 0 : residual);
    };
    if (commit && to !== d.own) {
      // Keep displacement and the dragged row where they are until the new order renders.
      landings.set(rows, { run, timer: setTimeout(() => land(), LAND_TIMEOUT_MS) });
      onMove(to);
      announce(to);
    } else run(false);
  }

  function settleRow(el: HTMLElement, residual: number) {
    el.style.transform = residual ? `translateY(${residual}px)` : "";
    if (!residual) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      el.style.transform = "";
      return;
    }
    el.setAttribute("data-settling", "");
    const end = () => {
      el.style.transform = "";
      el.removeAttribute("data-settling");
      settle.current = null;
    };
    const cancel = animateSpring(
      residual,
      0,
      0,
      SETTLE_SPRING,
      (value) => {
        el.style.transform = `translateY(${value}px)`;
      },
      end,
    );
    settle.current = () => {
      cancel();
      end();
    };
  }

  const time = timeLabel(stop.planned_arrival);
  const etaText = eta ? etaLabel(eta) : null;
  return (
    <li
      ref={(el) => {
        item.current = el;
        if (el) rows.current[index] = el;
      }}
      className="stop-row"
      data-editable={canEdit ? "" : undefined}
    >
      {canEdit && (
        <button
          type="button"
          className="stop-row__grip"
          aria-label={t("stop.reorder", { name: stop.place.name })}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => finish(true)}
          onPointerCancel={() => finish(false)}
        >
          <GripIcon />
        </button>
      )}
      <button
        type="button"
        className="stop-row__main"
        data-stop-open={stop.id}
        aria-label={t("stop.details", { name: stop.place.name })}
        onClick={onOpen}
      >
        <span className="stop-row__tile" data-overnight={overnight ? "" : undefined}>
          {time ?? index + 1}
        </span>
        <span className="stop-row__text">
          <span className="stop-row__name">{stop.place.name}</span>
          <span className="stop-row__meta">{stopMeta(stop)}</span>
          {hint}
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
          aria-label={t("stop.remove", { name: stop.place.name })}
          onClick={onRemove}
        >
          <TrashIcon />
        </button>
      )}
      {tripId && (
        <div className="stop-row__hours">
          <StopHours tripId={tripId} name={stop.place.name} rule={stop.place.opening_hours} date={date ?? null} />
        </div>
      )}
    </li>
  );
}
