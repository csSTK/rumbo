import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { meQuery } from '../../auth/api'
import { membersQuery } from '../members/api'
import { PreTrip } from './PreTrip'

// Every read of the trip is held back until the test opens the gate: the old code read the trip a second time
// for its currency and showed euros until that read answered.
const gate = vi.hoisted(() => ({ open: () => undefined as void, promise: Promise.resolve() }))
vi.mock('../local', async (original) => {
  const real = await original<typeof import('../local')>()
  return {
    ...real,
    readTrip: async (...args: Parameters<typeof real.readTrip>) => {
      await gate.promise
      return real.readTrip(...args)
    },
  }
})

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))

const TRIP = '11111111-1111-4111-8111-111111111111'
const trip = { id: TRIP, title: 'Maine', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'road_trip', currency: 'USD', version: 1 }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' as const },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' as const },
]

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('PreTrip balance card', () => {
  it("shows the amount in the trip's currency and never in euros", async () => {
    gate.promise = new Promise<void>((resolve) => (gate.open = resolve))
    await db.clearAll()
    await db.trips.put({ ...trip, deleted_at: null } as never)
    await db.expenses.put({
      id: 'e1', version: 1, deleted_at: null, trip_id: TRIP, paid_by_user_id: 'u2', category: 'food', amount_minor: 4000, currency: 'USD',
      amount_trip_minor: 4000, spent_on: '2027-05-20', split_method: 'equal',
      shares: [{ user_id: 'u1', share_minor: 2000 }, { user_id: 'u2', share_minor: 2000 }], created_at: '2027-05-20T10:00:00Z',
    } as never)
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR' } as never)
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    const { container } = render(
      <QueryClientProvider client={client}>
        <PreTrip trip={trip as never} days={[]} />
      </QueryClientProvider>,
    )
    await screen.findByText(/\$20\.00/)
    expect(container.textContent).not.toContain('€')
    gate.open()
    await new Promise((r) => setTimeout(r, 200))
    expect(container.textContent).toContain('$20.00')
    expect(container.textContent).not.toContain('€')
  })
})
