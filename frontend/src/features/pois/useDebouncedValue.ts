import { useEffect, useState } from "react";

/** Quiet time after the last chip toggle before a POI search is sent. */
export const CHIP_DEBOUNCE_MS = 350;

/** Returns `value` once it has stayed unchanged for `delayMs`; each change restarts the wait. */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}
