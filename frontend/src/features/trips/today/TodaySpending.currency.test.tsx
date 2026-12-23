import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import type { Day } from '../api'
import { TodaySpending } from './TodaySpending'

// The screen reads the trip through more than one live query and they answer in any order. Here every
// trip read but the first is held back, which under load happens by chance.
const gate = vi.hoisted(() => ({ reads: 0, open: () => undefined as void, promise: Promise.resolve() }))
vi.mock('../local', async (original) => {
  const real = await original<typeof import('../local')>()
  return {
    ...real,
    readTrip: async (...args: Parameters<typeof real.readTrip>) => {
      if (gate.reads++ > 0) await gate.promise
      return real.readTrip(...args)
    },
  }
})

const TRIP = '11111111-1111-4111-8111-111111111111'
const DATE = '2026-11-10'
const day = { id: 'd1', trip_id: TRIP, position: 0, stops: [] } as unknown as Day

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('TodaySpending while the trip is still being read', () => {
  it("never shows another currency than the trip's and keeps its section", async () => {
    gate.promise = new Promise<void>((resolve) => (gate.open = resolve))
    await db.clearAll()
    await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: DATE, end_date: DATE, travel_style: 'road_trip', daily_budget_minor: 6000, currency: 'USD', daily_budget_currency: 'USD' } as never)
    await db.expenses.put({ id: 'e1', version: 1, deleted_at: null, trip_id: TRIP, category: 'food', amount_minor: 4200, currency: 'USD', amount_trip_minor: 4200, spent_on: DATE, split_method: 'none', shares: [], created_at: '2026-11-09T10:00:00Z' } as never)
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TodaySpending tripId={TRIP} day={day} date={DATE} timeZone="Europe/Oslo" />
      </QueryClientProvider>,
    )

    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(section).toHaveTextContent('$42.00')
    gate.open()
    await waitFor(() => expect(section).toHaveTextContent(/\$42\.00 of \$60\.00/))
    expect(section).toBeInTheDocument()
  })
})
