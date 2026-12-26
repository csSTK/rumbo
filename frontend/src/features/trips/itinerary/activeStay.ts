import { useEffect, useRef, type RefObject } from "react";
import type { Stay } from "../api";
import type { PlanView } from "./planView";

/** The stay to highlight: the topmost of the visible stay sections in trip order (none when none is in view). */
export function pickActiveStay(visible: ReadonlySet<string>, order: readonly string[]): string | null {
  return order.find((id) => visible.has(id)) ?? null;
}

/**
 * The unfolded city of the Cities view. An open day is always visible, so its city wins, whatever was chosen and
 * however the stay list or the day's stay changed meanwhile. Else what the user chose (null: all folded), else,
 * while untouched (undefined), a trip's only city unfolded and several folded. A chosen city that is gone counts as none.
 */
export function resolveOpenStay(chosen: string | null | undefined, stays: readonly Stay[], selectedDayId: string | null = null): string | null {
  const ofDay = selectedDayId ? stays.find((s) => s.days.some((d) => d.id === selectedDayId)) : undefined;
  if (ofDay) return ofDay.id;
  if (chosen === undefined) return stays.length === 1 ? stays[0].id : null;
  return chosen !== null && stays.some((s) => s.id === chosen) ? chosen : null;
}

/** The stay whose pin is highlighted: the unfolded city in the Cities view, else the section in view. */
export function highlightedStay(view: PlanView, openStayId: string | null, inView: string | null): string | null {
  return view === "cities" && openStayId ? openStayId : inView;
}

/**
 * Reports which stay section is in view (the topmost one in a band near the top of the scroll area), so the map can
 * highlight that stay. Observes the `[data-stay-id]` elements under `container`; reports `null` when none is in view.
 */
export function useActiveStay(container: RefObject<HTMLElement | null>, stayIds: readonly string[], onChange?: (id: string | null) => void) {
  const report = useRef(onChange);
  report.current = onChange;
  const key = stayIds.join(",");
  useEffect(() => {
    const root = container.current;
    if (!root || !report.current || typeof IntersectionObserver === "undefined") return;
    const order = key ? key.split(",") : [];
    const visible = new Set<string>();
    let current: string | null = null;
    // The band is measured in the scroll area the user looks at (the phone sheet body, a desktop column), not the viewport.
    const scroller = root.closest<HTMLElement>("[data-scroll-root]");
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.stayId;
          if (!id) continue;
          if (entry.isIntersecting) visible.add(id);
          else visible.delete(id);
        }
        const next = pickActiveStay(visible, order);
        if (next !== current) {
          current = next;
          report.current?.(next);
        }
      },
      // A band in the upper part of the scroll area: the section the reader is looking at.
      { root: scroller, rootMargin: "0px 0px -60% 0px" },
    );
    root.querySelectorAll<HTMLElement>("[data-stay-id]").forEach((el) => observer.observe(el));
    return () => {
      observer.disconnect();
      if (current !== null) report.current?.(null);
    };
  }, [container, key]);
}
