import { useQuery } from '@tanstack/react-query'
import { visitedQuery } from './api'

/** Query key of my visited payload; the Members switch invalidates it. */
export const visitedQueryKey = visitedQuery().queryKey

/** My visited payload with `stale` (device copy after a failed fetch) and `offline` (nothing to show). */
export function useVisited() {
  const query = useQuery(visitedQuery())
  const result = query.data
  return {
    payload: result?.payload ?? null,
    fetchedAt: result?.fetchedAt ?? null,
    stale: result?.stale ?? false,
    offline: result?.offline ?? false,
    isPending: query.isPending,
    error: query.error,
    refetch: query.refetch,
  }
}
