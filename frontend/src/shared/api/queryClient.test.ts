import { describe, expect, it } from 'vitest'
import { ApiError } from './apiFetch'
import { queryClient } from './queryClient'

function retry(failureCount: number, error: unknown): boolean {
  const option = queryClient.getDefaultOptions().queries?.retry
  if (typeof option !== 'function') throw new Error('retry must be a predicate')
  return option(failureCount, error as Error)
}

describe('queryClient retry', () => {
  it.each([400, 401, 403, 404, 429])('does not retry an ApiError with status %i', (status) => {
    expect(retry(0, new ApiError(status, { code: 'x', message: 'x' }))).toBe(false)
  })

  it('keeps the default retry (3) for 5xx and other errors', () => {
    expect(retry(0, new ApiError(502, { code: 'x', message: 'x' }))).toBe(true)
    expect(retry(2, new TypeError('network'))).toBe(true)
    expect(retry(3, new TypeError('network'))).toBe(false)
  })
})
