import { dateAt } from "./itinerary/dayMeta";

export interface RangeStay {
  id: string;
  nights: number;
  /** The stay's live days (in trip order); only their ids matter. */
  days: { id: string }[];
}

export interface StayRange {
  /** 0-based index of the stay's first and last day in the trip. */
  first: number;
  last: number;
  /** ISO dates of those days; null without a trip start date. */
  start: string | null;
  end: string | null;
}

/**
 * Where each stay's days sit in the trip. Pure. A stay that owns days is placed where its days are (so
 * a planned trip with days outside any stay still shows the true dates); a stay without days follows the
 * previous stay, skips days outside any stay and spans its nights. Dates need a start date.
 */
export function stayRanges(stays: RangeStay[], days: { id: string }[], startDate: string | null): Map<string, StayRange> {
  const out = new Map<string, StayRange>();
  const owned = new Set(stays.flatMap((s) => s.days.map((d) => d.id)));
  let next = 0;
  for (const stay of stays) {
    const at = stay.days.map((d) => days.findIndex((x) => x.id === d.id)).filter((i) => i >= 0);
    let start = next;
    // A stay without days begins at the first day from `next` on that some stay owns (days outside any stay, i.e.
    // detached ones, are skipped), or past the last day when none follows; it then spans its nights from there.
    if (at.length === 0) while (start < days.length && !owned.has(days[start].id)) start++;
    const first = at.length > 0 ? Math.min(...at) : start;
    const last = at.length > 0 ? Math.max(...at) : start + Math.max(stay.nights, 1) - 1;
    out.set(stay.id, {
      first,
      last,
      start: startDate ? dateAt(startDate, first) : null,
      end: startDate ? dateAt(startDate, last) : null,
    });
    next = last + 1;
  }
  return out;
}
