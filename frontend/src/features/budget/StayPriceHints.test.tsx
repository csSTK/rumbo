import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'

const TRIP = '11111111-1111-4111-8111-111111111111'
type Role = 'owner' | 'editor' | 'viewer'
const place = (id: string, name: string, country: string) => ({
  id, version: 1, deleted_at: null, name, longitude: 0, latitude: 0, address: null, country_code: country, timezone: null, category: 'city',
})
const stayRow = (id: string, place_id: string, position: number, nights: number) => ({
  id, version: 1, trip_id: TRIP, place_id, position, nights, notes: null, deleted_at: null,
})

async function setup(role: Role, home: string | null | undefined, stays = true, lang: 'en' | 'de' = 'en', mode: 'online' | 'offline' = 'online') {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Asia', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'backpacking', daily_budget_minor: null, daily_budget_currency: null,
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  } as never)
  await db.memberships.put({ trip_id: TRIP, role })
  await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null, stay_id: 'A' } as never)
  if (stays) {
    await db.places.bulkPut([place('p1', 'Bangkok', 'TH'), place('p2', 'Atlantis', 'ZZ')] as never[])
    await db.stays.bulkPut([stayRow('A', 'p1', 0, 2), stayRow('B', 'p2', 1, 1)] as never[])
  }
  const me = { id: 'u1', email: 'a@example.com', display_name: 'Ada', home_currency: 'EUR', home_country: home, locale: lang, theme: 'system' }
  if (mode === 'offline') {
    await db.setMeta('settings', { userId: 'u1', settings: me })
    await db.setMeta(USER_KEY, 'u1')
  }
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') {
      if (mode === 'offline') return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve(Response.json(me))
    }
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json([]))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
  await i18n.changeLanguage(lang)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/budget`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

afterEach(async () => {
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
})

const section = () => screen.findByRole('region', { name: /Price level|Preisniveau/ }, { timeout: LAZY_CHUNK_TIMEOUT })

describe('stay price hints on the budget page', () => {
  it('shows the percent of home per stay when a home country is set', async () => {
    await setup('owner', 'DE')
    const s = await section()
    const row = within(s).getByText('Bangkok').closest('li') as HTMLElement
    // TH 0.2973 / DE 0.7718 = 38.5 -> 39
    expect(within(row).getByText('Prices here are about 39% of home')).toBeInTheDocument()
    expect(within(row).getByLabelText('Price level: 1 of 4')).toHaveTextContent('€')
    expect(within(row).getByText('2 nights')).toBeInTheDocument()
    expect(within(s).queryByRole('link', { name: 'Set your home country' })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows the tier and a Settings link without a home country', async () => {
    await setup('owner', null)
    const s = await section()
    expect(within(s).getByLabelText('Price level: 1 of 4')).toBeInTheDocument()
    expect(within(s).queryByText(/% of home/)).not.toBeInTheDocument()
    expect(within(s).getByRole('link', { name: 'Set your home country' })).toHaveAttribute('href', '/settings')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('lists a stay without price data without a tier or percentage', async () => {
    await setup('owner', 'DE')
    const s = await section()
    const row = within(s).getByText('Atlantis').closest('li') as HTMLElement
    expect(within(row).queryByLabelText(/Price level/)).not.toBeInTheDocument()
    expect(within(row).queryByText(/% of home/)).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows the same hints to a viewer', async () => {
    await setup('viewer', 'DE')
    const s = await section()
    expect(within(s).getByText('Prices here are about 39% of home')).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('still shows the percent of home offline from the cached user, without a Settings link', async () => {
    await setup('owner', 'DE', true, 'en', 'offline')
    const s = await section()
    expect(await within(s).findByText('Prices here are about 39% of home')).toBeInTheDocument()
    expect(within(s).queryByRole('link', { name: 'Set your home country' })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('is hidden when the trip has no stays', async () => {
    await setup('owner', 'DE', false)
    await screen.findByRole('heading', { name: 'Budget', level: 1 }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('region', { name: 'Price level' })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('speaks German', async () => {
    await setup('owner', 'DE', true, 'de')
    const s = await section()
    expect(within(s).getByText('Die Preise hier liegen bei etwa 39 % der Preise zu Hause')).toBeInTheDocument()
    expect(within(s).getByLabelText('Preisniveau: 1 von 4')).toBeInTheDocument()
    expect(within(s).getByText('2 Nächte')).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
})
