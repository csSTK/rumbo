import { useCallback } from "react";
import type { Booking } from "../../bookings/api";
import { isMine, useMineFilter, useMyId } from "../../bookings/mine";

/**
 * The Everyone / Mine scope of a trip's bookings in Today: the remembered choice, whether the
 * scope can be applied yet, and the filter itself.
 */
export function useBookingScope(tripId: string) {
  const me = useMyId();
  const [mine, setMine] = useMineFilter(tripId);
  // Mine waits for the user id: showing everyone meanwhile would contradict the toggle.
  const ready = !mine || me !== undefined;
  const inScope = useCallback(
    (bookings: Booking[]) => (mine && me ? bookings.filter((b) => isMine(b, me)) : bookings),
    [mine, me],
  );
  return { mine, setMine, ready, inScope };
}
