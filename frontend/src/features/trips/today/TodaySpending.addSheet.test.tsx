import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { meQuery } from '../../auth/api'
import type { Day } from '../api'
import { TodaySpending } from './TodaySpending'

const TRIP = '11111111-1111-4111-8111-111111111111'
const DATE = '2026-11-10'
const day = { id: 'd1', trip_id: TRIP, position: 0, stops: [] } as unknown as Day

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('TodaySpending on a trip row without a currency', () => {
  it('keeps an open add sheet and its input when /auth/me answers late', async () => {
    await db.clearAll()
    await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: DATE, end_date: DATE, travel_style: 'road_trip', role: 'owner' } as never)
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    let answer: (r: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn((url: string) => (url === '/api/auth/me' ? new Promise<Response>((resolve) => (answer = resolve)) : Promise.reject(new TypeError('offline')))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TodaySpending tripId={TRIP} day={day} date={DATE} timeZone="Europe/Oslo" />
      </QueryClientProvider>,
    )
    // The old code offered the sheet at once, in the fallback currency; the new code only when the currency is known.
    const early = await screen.findByRole('button', { name: 'Add expense' }, { timeout: 1500 }).catch(() => null)
    if (early) {
      await userEvent.click(early)
      await userEvent.type(await screen.findByLabelText('Amount'), '12.5')
    }
    const me = () => Response.json({ id: 'u1', email: 'a@b.c', display_name: null, home_currency: 'CHF' })
    answer(me())
    if (!early) {
      await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }))
      await userEvent.type(await screen.findByLabelText('Amount'), '12.5')
    }
    await new Promise((r) => setTimeout(r, 300))
    expect(screen.getByLabelText('Amount')).toHaveValue('12.5')
    const refetch = client.invalidateQueries({ queryKey: meQuery.queryKey })
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([u]) => u === '/api/auth/me')).toHaveLength(2))
    answer(me())
    await refetch
    await new Promise((r) => setTimeout(r, 300))
    await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('12.5'))
    expect(screen.getByRole('region', { name: "Today's spending" })).toBeInTheDocument()
  }, 20000)
})
