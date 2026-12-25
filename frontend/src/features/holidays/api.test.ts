import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { type ReactNode, createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { type DayHolidays, holidaysQuery, pickDayHolidayRow, useDayHolidayRow } from './api'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const ROWS: DayHolidays[] = [
  { day_id: 'd1', date: '2026-12-25', country: 'DE', holidays: [{ local_name: 'Weihnachtstag', name: 'Christmas Day' }] },
]

const run = () => new QueryClient({ defaultOptions: { queries: { retry: false } } }).fetchQuery(holidaysQuery('t1'))

beforeEach(async () => {
  apiFetch.mockReset()
  await db.meta.clear()
})

describe('holidaysQuery', () => {
  it('returns the rows online and stores them with the fetch time', async () => {
    apiFetch.mockResolvedValue(ROWS)
    const result = await run()
    expect(apiFetch).toHaveBeenCalledWith('/trips/t1/holidays')
    expect(result).toMatchObject({ rows: ROWS, fromDevice: false })
    const stored = await db.getMeta<{ rows: DayHolidays[]; fetchedAt: string }>('holidays:t1')
    expect(stored?.rows).toEqual(ROWS)
    expect(stored?.fetchedAt).toBe(result.fetchedAt)
  })

  it('serves the stored copy when the request fails without a server answer', async () => {
    apiFetch.mockResolvedValueOnce(ROWS)
    const first = await run()
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    const result = await run()
    expect(result).toEqual({ rows: ROWS, fetchedAt: first.fetchedAt, fromDevice: true })
  })

  it('throws offline when nothing is stored', async () => {
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(run()).rejects.toThrow('Failed to fetch')
  })

  it.each([401, 403, 404])('drops the stored copy on %s and throws', async (status) => {
    apiFetch.mockResolvedValueOnce(ROWS)
    await run()
    apiFetch.mockRejectedValue(new ApiError(status, { code: 'x', message: 'no' }))
    await expect(run()).rejects.toBeInstanceOf(ApiError)
    expect(await db.getMeta('holidays:t1')).toBeUndefined()
  })

  it('keeps the stored copy on a 500 and throws', async () => {
    apiFetch.mockResolvedValueOnce(ROWS)
    await run()
    apiFetch.mockRejectedValue(new ApiError(500, { code: 'x', message: 'boom' }))
    await expect(run()).rejects.toBeInstanceOf(ApiError)
    expect(await db.getMeta('holidays:t1')).toBeDefined()
  })
})

describe('pickDayHolidayRow', () => {
  it('returns the row of the day, with its country', () => {
    expect(pickDayHolidayRow(ROWS, 'd1')).toEqual(ROWS[0])
  })

  it('returns none for a day without holidays, an unknown day or no day', () => {
    expect(pickDayHolidayRow(ROWS, 'd2')).toBeUndefined()
    expect(pickDayHolidayRow(ROWS, null)).toBeUndefined()
    expect(pickDayHolidayRow(undefined, 'd1')).toBeUndefined()
  })
})

describe('holiday refetch on local changes', () => {
  const NOW = '2026-12-01T00:00:00Z'
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, children)

  it('refetches GET /holidays when a day changes its stay', async () => {
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'T' })
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: 't1', position: 0, stay_id: null })
    apiFetch.mockResolvedValue(ROWS)
    renderHook(() => useDayHolidayRow('t1', 'd1'), { wrapper })
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(apiFetch).toHaveBeenCalledTimes(1) // loading the store is no change
    await db.days.update('d1', { stay_id: 's2', version: 2, updated_at: NOW })
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2))
    expect(apiFetch).toHaveBeenLastCalledWith('/trips/t1/holidays')
  })
})

describe('pickDayHolidayRow date check', () => {
  it('hides a row fetched for another date than the day current date', () => {
    expect(pickDayHolidayRow(ROWS, 'd1', '2026-12-26')).toBeUndefined()
    expect(pickDayHolidayRow(ROWS, 'd1', '2026-12-25')).toEqual(ROWS[0])
  })

  it('hides a stale row in the hook, also from the device copy', async () => {
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'T', start_date: '2026-12-26' })
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: 't1', position: 0, stay_id: null })
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await db.setMeta('holidays:t1', { rows: ROWS, fetchedAt: '2026-12-01T00:00:00Z' })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, children)
    const { result } = renderHook(() => useDayHolidayRow('t1', 'd1'), { wrapper })
    await waitFor(() => expect(apiFetch).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current).toBeUndefined()
  })
})
