import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { type ReactNode, createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { type DayWeather, useDayWeather, useWeatherInvalidation } from './api'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const W: DayWeather = {
  day_id: 'd1', date: '2026-12-01', weather_code: 61, temp_max: 14, temp_min: 7,
  precipitation_mm: 4, precipitation_probability: 80, wind_gusts_kmh: 30, location_name: 'Porto',
}
const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, children)

beforeEach(async () => {
  apiFetch.mockReset()
  await db.meta.clear()
  await db.trips.clear()
  await db.days.clear()
})

describe('useDayWeather', () => {
  it('hides a row whose date differs from the day date, also from the device copy', async () => {
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'T', start_date: '2026-12-03' })
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: 't1', position: 0, stay_id: null })
    apiFetch.mockResolvedValue([W])
    const { result } = renderHook(() => useDayWeather('t1', 'd1'), { wrapper })
    await waitFor(() => expect(apiFetch).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current).toBeUndefined()

    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    const offline = renderHook(() => useDayWeather('t1', 'd1'), { wrapper })
    await new Promise((r) => setTimeout(r, 50))
    expect(offline.result.current).toBeUndefined()
  })

  it('shows a row whose date matches the day date', async () => {
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'T', start_date: '2026-11-30' })
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: 't1', position: 1, stay_id: null })
    apiFetch.mockResolvedValue([W])
    const { result } = renderHook(() => useDayWeather('t1', 'd1'), { wrapper })
    await waitFor(() => expect(result.current?.date).toBe('2026-12-01'))
  })
})

describe('useWeatherInvalidation', () => {
  it('refetches GET /weather when a day changes its stay or a stop', async () => {
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'T' })
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: 't1', position: 0, stay_id: null })
    apiFetch.mockResolvedValue([W])
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const w = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children)
    renderHook(() => { useWeatherInvalidation('t1'); useDayWeather('t1', 'd1') }, { wrapper: w })
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(apiFetch).toHaveBeenCalledTimes(1)
    await db.days.update('d1', { stay_id: 's2', version: 2 })
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2))
    expect(apiFetch).toHaveBeenLastCalledWith('/trips/t1/weather')
  })
})
