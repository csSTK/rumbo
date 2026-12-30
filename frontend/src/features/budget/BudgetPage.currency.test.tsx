import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { db } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'

// The page reads the trip through more than one live query. Here every trip read but the first is held back.
const gate = vi.hoisted(() => ({ reads: 0, open: () => undefined as void, promise: Promise.resolve() }))
vi.mock('../trips/local', async (original) => {
  const real = await original<typeof import('../trips/local')>()
  return {
    ...real,
    readTrip: async (...args: Parameters<typeof real.readTrip>) => {
      if (gate.reads++ > 0) await gate.promise
      return real.readTrip(...args)
    },
  }
})

const TRIP = '11111111-1111-4111-8111-111111111111'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('BudgetPage while the trip is still being read', () => {
  it("shows no amount in another currency than the trip's", async () => {
    gate.reads = 0
    gate.promise = new Promise<void>((resolve) => (gate.open = resolve))
    await db.clearAll()
    await db.setMeta('cursor', 'c0')
    await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12', travel_style: 'road_trip', daily_budget_minor: 6000, currency: 'USD', daily_budget_currency: 'USD' } as never)
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    await db.expenses.put({ id: 'e1', version: 1, deleted_at: null, trip_id: TRIP, category: 'food', amount_minor: 4200, currency: 'USD', amount_trip_minor: 4200, spent_on: '2026-11-10', note: 'Dinner', split_method: 'none', shares: [], created_at: '2026-11-09T10:00:00Z' } as never)
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/budget`] }))
    const { container } = render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)

    await screen.findByRole('heading', { name: 'Budget', level: 1 }, { timeout: LAZY_CHUNK_TIMEOUT })
    await new Promise((r) => setTimeout(r, 500)) // let the reads that are not held back answer
    expect(container.textContent).not.toContain('€')
    gate.open()
    await waitFor(() => expect(container.textContent).toContain('Spent $42.00'), { timeout: LAZY_CHUNK_TIMEOUT })
    expect(container.textContent).not.toContain('€')
  }, LAZY_CHUNK_TIMEOUT * 2)
})
