import { useEffect } from "react";
import { apiFetch } from "../../../shared/api/apiFetch";
import { syncEngine } from "../../../shared/offline/instance";
import type { Day } from "../api";

const attempted = new Set<string>();

/** Test hook: forgets which days were already requested this session. */
export function resetOpeningHoursFillSession(): void {
  attempted.clear();
}

/**
 * Asks the server once per day and session to fill the missing opening hours of the day's places
 * (editors, online, at least one place without hours), then pulls the sync. Errors are silent:
 * the rows keep "Hours unknown".
 */
export function useOpeningHoursFill(tripId: string, day: Day | null | undefined, canEdit: boolean, online: boolean): void {
  const dayId = day?.id ?? null;
  const missing = day?.stops.some((s) => s.place && !s.place.opening_hours) ?? false;
  useEffect(() => {
    if (!dayId || !canEdit || !online || !missing) return;
    const key = `${tripId}:${dayId}`;
    if (attempted.has(key)) return;
    attempted.add(key);
    void (async () => {
      try {
        const res = await apiFetch<{ filled: number }>(`/trips/${tripId}/days/${dayId}/opening-hours-fill`, { method: "POST" });
        if (res.filled > 0) await syncEngine.syncNow();
      } catch {
        // Silent: the rows keep "Hours unknown".
      }
    })();
  }, [tripId, dayId, canEdit, online, missing]);
}
