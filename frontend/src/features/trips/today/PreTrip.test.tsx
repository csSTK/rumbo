import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { LOCAL_WRITE_TIMEOUT } from '../../../test/waits'
import { meQuery } from '../../auth/api'
import { documentsQuery } from '../../documents/api'
import { membersQuery } from '../members/api'
import { TodayPage } from '../TodayPage'
import { seedItinerary, type SeedDay } from '../testSeed'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, search }: { children: React.ReactNode; to: string; search?: unknown }) => (
    <a href={to} data-search={JSON.stringify(search ?? null)}>{children}</a>
  ),
}))

const TRIP = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'road_trip',
  vehicle_profile: 'car', currency: 'EUR', version: 1, created_at: '2027-05-01T10:00:00Z', updated_at: '2027-05-01T10:00:00Z',
}
const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en' as const, theme: 'system' as const }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' as const },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' as const },
]
const days: SeedDay[] = [0, 1, 2].map((i) => ({
  id: `d${i}`, trip_id: TRIP, position: i, title: null, notes: null, overnight_stop_id: null, version: 1, stays_id: null, stop_ids: [], stops: [],
})) as unknown as SeedDay[]

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, title: id, category: null, quantity: null, assignee_user_id: null,
  private_user_id: null, checked_at: null, checked_by_user_id: null, position: 0, ...over,
})

async function seed(extra: { stay?: boolean; items?: object[]; expenses?: object[] } = {}) {
  await seedItinerary(trip, 'owner', days)
  await db.meta.put({ key: 'me', value: 'u1' } as never).catch(() => undefined)
  if (extra.stay) {
    await db.places.put({ id: 'pl', name: 'Lisbon', longitude: -9, latitude: 38, country_code: 'PT', version: 1, deleted_at: null } as never)
    await db.stays.put({ id: 's1', trip_id: TRIP, place_id: 'pl', position: 0, nights: 2, notes: null, version: 1, deleted_at: null } as never)
    await db.days.toCollection().modify({ stay_id: 's1' })
  }
  await db.checklist_items.bulkPut((extra.items ?? []) as never)
  await db.expenses.bulkPut((extra.expenses ?? []) as never)
}

function renderToday(docs: object[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQuery.queryKey, ME)
  client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
  client.setQueryData(documentsQuery.queryKey, docs as never)
  render(<QueryClientProvider client={client}><TodayPage tripId={TRIP} /></QueryClientProvider>)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-05-25T09:00:00Z'))
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Today before the trip', () => {
  it('shows packing, documents, nights without lodging and open balances from the local data', async () => {
    await seed({
      stay: true,
      items: [item('a', { checked_at: '2027-05-20T10:00:00Z' }), item('b'), item('c', { assignee_user_id: 'u1' }), item('d', { assignee_user_id: 'u1', checked_at: 'x' })],
      expenses: [{
        id: 'e1', version: 1, deleted_at: null, trip_id: TRIP, paid_by_user_id: 'u1', amount_minor: 10000, currency: 'EUR',
        amount_trip_minor: 10000, spent_on: '2027-05-20', split_method: 'equal', category: 'food',
        shares: [{ user_id: 'u1', share_minor: 5000 }, { user_id: 'u2', share_minor: 5000 }],
      }],
    })
    renderToday([
      { id: 'p', kind: 'passport', title: 'Passport', expires_on: '2027-06-02', trip_id: null },
      { id: 'q', kind: 'visa', title: 'Visa', expires_on: '2028-01-01', trip_id: null },
    ])
    expect(await screen.findByText(/starts in 7 days/)).toBeInTheDocument()
    const packing = await screen.findByRole('region', { name: 'Packing' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(packing).toHaveTextContent('2 of 4 items packed')
    expect(packing).toHaveTextContent('Mine: 1 of 2')
    expect(screen.getByRole('region', { name: /1 document expires/ })).toHaveTextContent('Passport')
    expect(screen.queryByText(/Visa/)).toBeNull()
    await waitFor(() => expect(screen.getByRole('region', { name: 'Places to sleep' })).toHaveTextContent('2 nights without a place to sleep'), { timeout: LOCAL_WRITE_TIMEOUT })
    const balance = await screen.findByRole('region', { name: 'Open balances' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(balance).toHaveTextContent('1 payment still open')
    expect(balance).toHaveTextContent('The group owes you')
    expect(within(balance).getByRole('link', { name: 'Open budget' })).toHaveAttribute('href', '/trips/$tripId/budget')
  })

  it('hides blocks with nothing open', async () => {
    await seed({ items: [item('a', { checked_at: 'x' })] })
    renderToday([{ id: 'q', kind: 'visa', title: 'Visa', expires_on: '2028-01-01', trip_id: null }])
    await screen.findByText(/starts in 7 days/)
    await new Promise((r) => setTimeout(r, 200))
    expect(screen.queryByRole('region', { name: 'Packing' })).toBeNull()
    expect(screen.queryByRole('region', { name: /document/ })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Places to sleep' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Open balances' })).toBeNull()
  })
})
