import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { db } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }

async function setup(trip: Record<string, unknown>) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Alps', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...trip,
  } as never)
  await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  await db.setMeta('userId', 'u1')
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json([]))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
}

function renderNew() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/bookings/new`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('NewBookingPage save failure', () => {
  it('stays open with an alert when the local store rejects the write', async () => {
    await setup({ currency: 'CHF' })
    renderNew()
    await userEvent.type(await screen.findByLabelText('Provider', undefined, { timeout: LAZY_CHUNK_TIMEOUT }), 'Hotel Alfama')
    vi.spyOn(db.outbox, 'get').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save on this device')
    expect(screen.getByRole('button', { name: 'Save booking' })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('NewBookingPage currency', () => {
  it('starts with the trip currency when the trip has no daily budget', async () => {
    await setup({ currency: 'CHF', daily_budget_currency: null })
    renderNew()
    expect(await screen.findByLabelText('Currency', undefined, { timeout: LAZY_CHUNK_TIMEOUT })).toHaveValue('CHF')
  })

  it('starts with the trip currency, not the daily budget currency', async () => {
    await setup({ currency: 'CHF', daily_budget_currency: 'EUR', daily_budget_minor: 5000 })
    renderNew()
    expect(await screen.findByLabelText('Currency', undefined, { timeout: LAZY_CHUNK_TIMEOUT })).toHaveValue('CHF')
  })
})
