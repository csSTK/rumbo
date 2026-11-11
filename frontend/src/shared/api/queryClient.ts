import { QueryClient } from '@tanstack/react-query'
import { ApiError } from './apiFetch'

const DEFAULT_RETRIES = 3

/** Client errors (429 included) will not change by asking again, and each retry spends rate limit. */
export function shouldRetry(failureCount: number, error: Error): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false
  return failureCount < DEFAULT_RETRIES
}

export const queryClient = new QueryClient({ defaultOptions: { queries: { retry: shouldRetry } } })
