import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { type DayHolidays, holidaysQuery, pickDayHolidays } from './api'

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

describe('pickDayHolidays', () => {
  it('returns the holidays of the day', () => {
    expect(pickDayHolidays(ROWS, 'd1')).toEqual(ROWS[0].holidays)
  })

  it('returns none for a day without holidays, an unknown day or no day', () => {
    expect(pickDayHolidays(ROWS, 'd2')).toEqual([])
    expect(pickDayHolidays(ROWS, null)).toEqual([])
    expect(pickDayHolidays(undefined, 'd1')).toEqual([])
  })
})
