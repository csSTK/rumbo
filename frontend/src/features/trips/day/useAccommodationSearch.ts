import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { accommodationSearchQuery, type Bbox } from "../api";

/**
 * The accommodation name search of a city trip: first inside its area box, and without it when the area has
 * nothing or the user asked to search further away (like AddStop). No box means one unbounded search.
 */
export function useAccommodationSearch(q: string, near: [number, number] | null, bbox: Bbox | null, enabled: boolean) {
  // The query the user asked to search further away for.
  const [widerFor, setWiderFor] = useState<string | null>(null);
  const bounded = useQuery({ ...accommodationSearchQuery(q, near ?? [0, 0], bbox), enabled });
  const nothingInArea = bounded.data?.length === 0;
  const wider = enabled && bbox !== null && (nothingInArea || widerFor === q);
  const unbounded = useQuery({ ...accommodationSearchQuery(q, near ?? [0, 0]), enabled: wider });
  // The results from the area stay until wider ones arrive, and when the wider search fails.
  const widerResults = wider && unbounded.data?.length ? unbounded.data : null;
  const failed = bounded.isError ? bounded.error : wider && unbounded.isError ? unbounded.error : null;
  return {
    results: widerResults ?? bounded.data,
    isLoading: bounded.isLoading || (wider && unbounded.isLoading),
    error: failed,
    retry: () => void (bounded.isError ? bounded.refetch() : unbounded.refetch()),
    /** Nothing in the area or the user asked: the list comes from further away. */
    widened: widerResults !== null,
    /** The area gave nothing and the wider search found nothing either. */
    none: wider ? nothingInArea && unbounded.data?.length === 0 : bbox === null && nothingInArea,
    offerWider: enabled && bbox !== null && (wider ? unbounded.isError : !!bounded.data?.length),
    searchWider: () => (wider ? void unbounded.refetch() : setWiderFor(q)),
    searchingWider: wider && unbounded.isLoading,
    wasEmptyInArea: nothingInArea,
  };
}
