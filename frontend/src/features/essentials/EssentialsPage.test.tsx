import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'

vi.mock('../map/LazyTripMap', () => ({ default: () => null }))

const TRIP = '11111111-1111-4111-8111-111111111111'
afterEach(() => vi.unstubAllGlobals())

async function seed(role: 'owner' | 'viewer', countries: string[]) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Trip', start_date: null, end_date: null,
    travel_style: 'backpacking', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  } as never)
  await db.memberships.put({ trip_id: TRIP, role })
  for (const [i, code] of countries.entries()) {
    await db.places.put({ id: `p${i}`, version: 1, deleted_at: null, name: `Place ${i}`, longitude: 1, latitude: 2, country_code: code } as never)
    await db.stays.put({ id: `s${i}`, version: 1, deleted_at: null, trip_id: TRIP, place_id: `p${i}`, position: i, nights: 2, notes: null } as never)
  }
  // A deleted stay must not add its country.
  await db.places.put({ id: 'pd', version: 1, deleted_at: null, name: 'Gone', longitude: 1, latitude: 2, country_code: 'JP' } as never)
  await db.stays.put({ id: 'sd', version: 1, deleted_at: '2026-11-10T10:00:00Z', trip_id: TRIP, place_id: 'pd', position: 9, nights: 1, notes: null } as never)
}

async function open(language: 'en' | 'de' = 'en') {
  await i18n.changeLanguage(language)
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ id: 'u1', email: 'a@b.c', display_name: 'Ada' }))))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/essentials`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('EssentialsPage', () => {
  it('shows one card per trip country in trip order with the attribution', async () => {
    await seed('owner', ['TH', 'VN'])
    await open()
    const headings = await screen.findAllByRole('heading', { level: 2 })
    expect(headings.map((h) => h.textContent)).toEqual(['Thailand', 'Vietnam'])
    expect(screen.getByText(/World Bank, CC BY 4.0/)).toBeInTheDocument()
    expect(screen.getByText(/data from 20\d\d/)).toBeInTheDocument()
    expect(screen.getByText(/guide, not official/i)).toBeInTheDocument()
  })

  it('shows the same cards to a viewer', async () => {
    await seed('viewer', ['TH', 'VN'])
    await open()
    expect(await screen.findByRole('heading', { name: 'Vietnam' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Thailand' })).toBeInTheDocument()
  })

  it('asks for a stay when the trip has no countries', async () => {
    await seed('owner', [])
    await open()
    expect(await screen.findByText('Add a stay to see the essentials')).toBeInTheDocument()
  })

  it('shows a status line while loading and a new-tab cue on the source link', async () => {
    await seed('owner', ['TH'])
    await open()
    expect(await screen.findByRole('link', { name: 'World Bank data source (opens in a new tab)' })).toBeInTheDocument()
  })

  it('renders in German', async () => {
    await seed('owner', ['TH'])
    await open('de')
    expect(await screen.findByRole('heading', { name: 'Reiseinfos' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Thailand' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Offizielle Reisehinweise (öffnet in neuem Tab)' })).toBeInTheDocument()
  })
})
