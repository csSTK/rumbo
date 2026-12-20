import { haversine } from "./optimiseOrder";

/** City trips: stops further apart than this (straight line, km) are a transfer, not a walk. Copy of the backend `CITY_TRANSFER_KM`. */
export const CITY_TRANSFER_KM = 20;

/**
 * Whether a consecutive stop pair of a city trip is a transfer (never routed): its days belong to different
 * stays (a stay and no stay differ) or its stops are more than CITY_TRANSFER_KM apart. Copy of the backend
 * `trips/legs.py is_transfer`, pinned by backend/tests/trips/transfer_reference.json. Other travel styles never transfer.
 */
export function isTransfer(
  city: boolean,
  a: { longitude: number; latitude: number },
  b: { longitude: number; latitude: number },
  aStay: string | null | undefined,
  bStay: string | null | undefined,
): boolean {
  return city && ((aStay ?? null) !== (bStay ?? null) || haversine({ id: "a", ...a }, { id: "b", ...b }) / 1000 > CITY_TRANSFER_KM);
}
