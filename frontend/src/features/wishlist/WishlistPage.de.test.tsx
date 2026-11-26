import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'

vi.mock('../map/LazyTripMap', () => ({ default: () => null }))

const TRIP = '11111111-1111-4111-8111-111111111111'

afterEach(() => vi.unstubAllGlobals())

it('renders the wishlist in German', async () => {
  await i18n.changeLanguage('de')
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lissabon', start_date: null, end_date: null,
    travel_style: 'city_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  await db.places.put({ id: 'p1', version: 1, deleted_at: null, name: 'Cafe', longitude: 1, latitude: 2, country_code: 'PT' } as never)
  await db.wishlist_items.put({
    id: 'i1', version: 1, deleted_at: null, trip_id: TRIP, place_id: 'p1', note: null, category: null,
    added_by_user_id: null, position: 0,
  } as never)
  vi.stubGlobal('fetch', vi.fn((url: string) =>
    url === '/api/auth/me'
      ? Promise.resolve(Response.json({ id: 'u1', email: 'a@b.c', display_name: 'Ada' }))
      : url === `/api/trips/${TRIP}/members`
        ? Promise.resolve(Response.json([]))
        : Promise.reject(new Error(`unexpected ${url}`)),
  ))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/wishlist`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  expect(await screen.findByRole('heading', { name: 'Merkliste' })).toBeInTheDocument()
  expect(await screen.findByRole('button', { name: 'Cafe bearbeiten' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Cafe entfernen' })).toBeInTheDocument()
  expect(screen.getByText('Ort merken')).toBeInTheDocument()
})
