import { useSyncExternalStore } from "react";
import { isRoutingUnavailable } from "../../shared/api/errorText";

/** Trips whose last leg recompute failed because the routing provider is down (per session, not stored). */
const down = new Set<string>();
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

/** Records the outcome of a leg recompute: a provider failure marks the trip, success clears it, other errors leave it. */
export function noteRecompute(tripId: string, error?: unknown): void {
  const next = error === undefined ? false : isRoutingUnavailable(error) ? true : down.has(tripId);
  if (next === down.has(tripId)) return;
  if (next) down.add(tripId);
  else down.delete(tripId);
  emit();
}

/** True while the last recompute of the trip failed on a routing provider error. */
export function useRoutingUnavailable(tripId: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => down.has(tripId),
  );
}
