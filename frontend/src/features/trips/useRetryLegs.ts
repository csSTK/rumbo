import { useMutation, useQueryClient } from "@tanstack/react-query";
import { syncEngine } from "../../shared/offline/instance";
import { feasibilityQuery, recomputeLegs } from "./api";
import { noteRecompute } from "./routingStatus";

/** Manual leg recompute (the Retry of the day view and Today): pushes pending edits, routes, pulls the legs. */
export function useRetryLegs(tripId: string) {
  const client = useQueryClient();
  return useMutation({
    // Push pending edits first, so the server routes the stops the user sees.
    mutationFn: async () => {
      await syncEngine.syncNow();
      await recomputeLegs(tripId);
    },
    onError: (error) => noteRecompute(tripId, error),
    onSuccess: async () => {
      noteRecompute(tripId);
      await syncEngine.syncNow(); // the recomputed legs arrive with the next pull
      void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey });
    },
  });
}
