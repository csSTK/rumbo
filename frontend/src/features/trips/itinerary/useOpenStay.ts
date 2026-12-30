import { useCallback, useEffect, useState } from "react";
import type { Stay } from "../api";
import { resolveOpenStay } from "./activeStay";

/**
 * The unfolded city of the Cities view, as one resolved fact for the list, the day sheet and the map. The user's
 * choice (null: all folded) belongs to one trip; untouched, a trip's only city starts unfolded and several start
 * folded, and an open day always keeps its city unfolded.
 */
export function useOpenStay(tripId: string, stays: readonly Stay[] | undefined, selectedId: string | null) {
  const [choice, setChoice] = useState<{ tripId: string; open: string | null } | null>(null);
  const chosen = choice && choice.tripId === tripId ? choice.open : undefined;
  const openStayId = resolveOpenStay(chosen, stays ?? [], selectedId);
  const onOpenStay = useCallback(
    (id: string | null) => setChoice((c) => (c && c.tripId === tripId && c.open === id ? c : { tripId, open: id })),
    [tripId],
  );
  // The only city is unfolded because nothing was chosen; make that a choice so a second city does not fold it (also while the list is not mounted).
  const onlyStayId = stays?.length === 1 ? stays[0].id : null;
  useEffect(() => {
    if (chosen === undefined && onlyStayId) onOpenStay(onlyStayId);
  }, [chosen, onlyStayId, onOpenStay]);
  // An open day's city is the choice too, so it stays unfolded when the day closes.
  useEffect(() => {
    if (selectedId && openStayId && chosen !== openStayId) onOpenStay(openStayId);
  }, [selectedId, openStayId, chosen, onOpenStay]);
  return { openStayId, onOpenStay };
}
