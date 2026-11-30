import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { syncEngine } from "../../shared/offline/instance";
import { feasibilityQuery, recomputeLegs } from "./api";
import { noteRecompute } from "./routingStatus";

/**
 * The server routes at most 10 pairs per write and per POST /legs/recompute, so a bulk write (AI draft,
 * poll close) leaves pairs uncomputed. While `uncomputed` pairs remain, calls recompute (after pushing
 * pending edits, and pulling the routed legs) one call at a time, without user action. It stops on any
 * error (a 429 included: the manual Retry stays available) and when a call did not lower the count;
 * a changed count (new edits, a pull) starts it again.
 */
export function useAutoRecomputeLegs(tripId: string, uncomputed: number, enabled: boolean): void {
  const running = useRef(false);
  /** The count the last attempt started from (per trip); the same count again means no progress. */
  const lastAttempt = useRef<{ tripId: string; count: number } | null>(null);
  const [tick, setTick] = useState(0);
  const client = useQueryClient();

  useEffect(() => {
    if (!enabled || uncomputed <= 0 || running.current) return;
    const last = lastAttempt.current;
    if (last && last.tripId === tripId && last.count === uncomputed) return;
    lastAttempt.current = { tripId, count: uncomputed };
    running.current = true;
    void (async () => {
      try {
        await syncEngine.syncNow(); // the server routes the stops the user sees
        await recomputeLegs(tripId);
        noteRecompute(tripId);
        await syncEngine.syncNow(); // the routed legs arrive with the next pull
        void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey }); // drive-time warnings changed
      } catch (error) {
        // Rate limit or routing failure: leave the rest to the manual retry; a provider failure is shown.
        noteRecompute(tripId, error);
      } finally {
        running.current = false;
        setTick((n) => n + 1);
      }
    })();
  }, [tripId, uncomputed, enabled, tick, client]);
}
