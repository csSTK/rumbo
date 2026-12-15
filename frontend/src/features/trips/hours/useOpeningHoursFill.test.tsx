import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Day } from '../api'
import { resetOpeningHoursFillSession, useOpeningHoursFill } from './useOpeningHoursFill'

const apiFetch = vi.hoisted(() => vi.fn())
const syncNow = vi.hoisted(() => vi.fn(async (): Promise<string> => 'ok'))
vi.mock('../../../shared/api/apiFetch', async (orig) => ({ ...(await orig<object>()), apiFetch }))
vi.mock('../../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))

function day(id: string, hours: (string | null)[]): Day {
  return {
    id,
    stops: hours.map((h, i) => ({ id: `${id}-s${i}`, place: { opening_hours: h } })),
  } as unknown as Day
}

beforeEach(() => {
  resetOpeningHoursFillSession()
  apiFetch.mockReset()
  apiFetch.mockResolvedValue({ filled: 0 })
  syncNow.mockClear()
})

describe('useOpeningHoursFill', () => {
  it('calls the endpoint once for an editor opening a day with a place without hours', async () => {
    const d = day('d1', ['Mo-Su 10:00-18:00', null])
    const { rerender } = renderHook(({ dd }) => useOpeningHoursFill('t1', dd, true, true), { initialProps: { dd: d } })
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1))
    expect(apiFetch).toHaveBeenCalledWith('/trips/t1/days/d1/opening-hours-fill', { method: 'POST' })
    rerender({ dd: day('d1', [null]) })
    rerender({ dd: day('d2', ['x']) })
    rerender({ dd: day('d1', [null]) }) // reopening the same day in the session
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('makes no call for a viewer, offline, or when every place has hours', () => {
    renderHook(() => useOpeningHoursFill('t1', day('d1', [null]), false, true))
    renderHook(() => useOpeningHoursFill('t1', day('d2', [null]), true, false))
    renderHook(() => useOpeningHoursFill('t1', day('d3', ['Mo-Su 10:00-18:00']), true, true))
    renderHook(() => useOpeningHoursFill('t1', day('d4', []), true, true))
    renderHook(() => useOpeningHoursFill('t1', null, true, true))
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('pulls the sync when places were filled', async () => {
    apiFetch.mockResolvedValue({ filled: 2 })
    renderHook(() => useOpeningHoursFill('t1', day('d1', [null]), true, true))
    await waitFor(() => expect(syncNow).toHaveBeenCalledTimes(1))
  })

  it('does not pull the sync for filled 0 and stays silent on an error', async () => {
    renderHook(() => useOpeningHoursFill('t1', day('d1', [null]), true, true))
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1))
    apiFetch.mockRejectedValue(new Error('429'))
    renderHook(() => useOpeningHoursFill('t1', day('d2', [null]), true, true))
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2))
    expect(syncNow).not.toHaveBeenCalled()
  })
})
