import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { db } from '../../shared/offline/db'

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

const at = (d: number, h: number) => new Date(2026, 10, d, h).toISOString()

function booking(id: string, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, stop_id: null, type: 'train', provider: 'Renfe',
    confirmation_code: 'ABC123', starts_at: at(10, 8), ends_at: null, start_place_id: null, end_place_id: null,
    price_minor: 4550, currency: 'EUR', details: { seat: '12A' }, has_attachment: false, source: 'manual',
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
  }
}

async function renderDetail(row: Record<string, unknown>) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role: 'viewer' })
  await db.setMeta('userId', 'u1')
  await db.bookings.put(row as never)
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/bookings/${row.id}`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('booking detail travellers', () => {
  it('shows the traveller names of a booking', async () => {
    await renderDetail(booking('b-bo', { traveller_ids: ['u2'] }))
    expect(await screen.findByText('Bo')).toBeInTheDocument()
    expect(screen.queryByText('Everyone')).not.toBeInTheDocument()
  })

  it('shows Everyone for a booking without travellers', async () => {
    await renderDetail(booking('b-all'))
    expect(await screen.findByText('Everyone')).toBeInTheDocument()
  })

  it('shows a count instead of Everyone when no traveller can be resolved', async () => {
    await renderDetail(booking('b-gone', { traveller_ids: ['u9'] }))
    expect(await screen.findByText('1 traveller')).toBeInTheDocument()
    expect(screen.queryByText('Everyone')).not.toBeInTheDocument()
  })

  it('pluralises the count for several unresolved travellers', async () => {
    await renderDetail(booking('b-gone2', { traveller_ids: ['u8', 'u9'] }))
    expect(await screen.findByText('2 travellers')).toBeInTheDocument()
    expect(screen.queryByText('Everyone')).not.toBeInTheDocument()
  })
})
