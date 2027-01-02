import { QueryClient, onlineManager, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { type ReactNode, createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { type VisitedPayload, visitedMetaKey } from './api'
import { useVisited, visitedQueryKey } from './useVisited'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const PAYLOAD: VisitedPayload = {
  years: [2026],
  stats: { countries: 1, places: 0, trips: 1, nights: 3, km_driven: 0, km_other: 0, first_trip: null, latest_trip: null },
  stats_by_year: {},
  countries: [{ code: 'PT', years: [2026], trip_ids: ['t'] }],
  places: [],
  trips: [],
}

function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
  return renderHook(() => useVisited(), { wrapper })
}

beforeEach(async () => {
  apiFetch.mockReset()
  await db.meta.clear()
})

// Runs even when a test fails or times out, so the global online state and
// spies never leak into the tests that follow.
afterEach(() => {
  onlineManager.setOnline(true)
  vi.restoreAllMocks()
})

describe('useVisited', () => {
  it('fetches /me/visited and stores the payload with its fetch time in meta', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    const { result } = render()
    await waitFor(() => expect(result.current.payload).toEqual(PAYLOAD))
    expect(apiFetch).toHaveBeenCalledWith('/me/visited')
    expect(result.current.stale).toBe(false)
    const stored = await db.getMeta<{ payload: VisitedPayload; fetchedAt: string }>(visitedMetaKey)
    expect(stored?.payload).toEqual(PAYLOAD)
    expect(stored?.fetchedAt).toBe(result.current.fetchedAt)
  })

  it('serves the stored payload with stale=true when the fetch fails offline', async () => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    const { result } = render()
    await waitFor(() => expect(result.current.payload).toEqual(PAYLOAD))
    expect(result.current.stale).toBe(true)
    expect(result.current.fetchedAt).toBe('2026-12-01T10:00:00.000Z')
  })

  it('serves the stored payload on a server error', async () => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    apiFetch.mockRejectedValue(new ApiError(500, { code: 'internal', message: 'boom' }))
    const { result } = render()
    await waitFor(() => expect(result.current.stale).toBe(true))
    expect(result.current.payload).toEqual(PAYLOAD)
  })

  it('shows the offline state without a crash when nothing is stored', async () => {
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    const { result } = render()
    await waitFor(() => expect(result.current.offline).toBe(true))
    expect(result.current.payload).toBeNull()
    expect(result.current.error).toBeNull()
  })

  it.each([401, 403])('drops the stored copy on %s and reports the error', async (status) => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    apiFetch.mockRejectedValue(new ApiError(status, { code: 'unauthorized', message: 'no' }))
    const { result } = render()
    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(await db.getMeta(visitedMetaKey)).toBeUndefined()
  })

  it('answers from the stored copy while navigator.onLine is false', async () => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    onlineManager.setOnline(false)
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    const { result } = render()
    await waitFor(() => expect(result.current.payload).toEqual(PAYLOAD))
    expect(result.current.stale).toBe(true)
  })

  it('exports the query key', () => {
    expect(visitedQueryKey).toEqual(['me', 'visited'])
  })
})
