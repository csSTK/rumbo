import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import 'fake-indexeddb/auto'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TripShell } from './TripShell'
import { seedItinerary } from './testSeed'

vi.mock('../map/LazyTripMap', () => ({ default: () => <div data-testid="map" /> }))
// Stable like the real (memoized) hook: the shell reports the result in an effect, a fresh object per render would loop.
const overview = vi.hoisted(() => ({ markers: [], routes: [], transport: [], inset: { bottom: 0, left: 0 }, fitBbox: null }))
vi.mock('./useOverviewMap', () => ({ useOverviewMap: () => overview }))

const TRIP_ID = 't1'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-08', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1,
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', role: 'owner',
}

let notificationCalls = 0
beforeEach(() => {
  notificationCalls = 0
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/notifications')) {
      notificationCalls += 1
      return Response.json({ items: [], unread_count: 5, has_more: false })
    }
    return new Response('{}', { status: 404 })
  }))
})
afterEach(() => vi.unstubAllGlobals())

async function renderAt(path: string) {
  await seedItinerary(trip, 'owner', [])
  const root = createRootRoute()
  const shell = createRoute({ getParentRoute: () => root, path: '/trips/$tripId', component: () => <TripShell tripId={TRIP_ID} /> })
  const routes = [
    createRoute({ getParentRoute: () => shell, path: '/', component: () => <h1>Plan screen</h1> }),
    createRoute({ getParentRoute: () => shell, path: 'budget', component: () => <h1>Budget screen</h1> }),
    createRoute({ getParentRoute: () => shell, path: 'bookings', component: () => <h1>Bookings screen</h1> }),
    createRoute({ getParentRoute: () => shell, path: 'members', component: () => <h1>Members screen</h1> }),
    createRoute({ getParentRoute: () => shell, path: 'story', component: () => <h1>Story screen</h1> }),
  ]
  const router = createRouter({ routeTree: root.addChildren([shell.addChildren(routes)]), history: createMemoryHistory({ initialEntries: [path] }) })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return router
}

describe('TripShell panel header on desktop', () => {
  it.each(['budget', 'bookings', 'members'])('shows the trip title, the bell and the overflow menu above %s, once', async (section) => {
    await renderAt(`/trips/${TRIP_ID}/${section}`)
    await screen.findByRole('heading', { level: 1 })
    const header = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.trip-shell__panel > .trip-panel-header')
      expect(el).not.toBeNull()
      return el!
    })
    expect(within(header).getByText('Portugal')).toBeInTheDocument()
    expect(await within(header).findByRole('button', { name: 'Notifications, 5 unread' })).toBeInTheDocument()
    // The menu reads the trip from the local store, so it can follow the bell by a tick.
    expect(await within(header).findByRole('button', { name: 'More' })).toBeInTheDocument()
    expect(document.querySelectorAll('.trip-panel-header')).toHaveLength(1)
    expect(notificationCalls).toBe(1)
  })

  it('shows the same header on Story outside the panel', async () => {
    await renderAt(`/trips/${TRIP_ID}/story`)
    await screen.findByRole('heading', { name: 'Story screen' })
    await waitFor(() => expect(document.querySelector('.trip-shell > .trip-panel-header--story')).not.toBeNull())
    expect(document.querySelector('.trip-shell__panel')).toBeNull()
  })

  it('leaves Plan to its own panel header (no shell header)', async () => {
    await renderAt(`/trips/${TRIP_ID}`)
    await screen.findByRole('heading', { name: 'Plan screen' })
    expect(document.querySelector('.trip-panel-header')).toBeNull()
  })

  it('keeps the same header while switching sections, with a working menu and one notifications request', async () => {
    const user = userEvent.setup()
    const router = await renderAt(`/trips/${TRIP_ID}/budget`)
    await screen.findByRole('button', { name: 'Notifications, 5 unread' })
    const header = document.querySelector('.trip-panel-header')
    await act(() => router.navigate({ to: `/trips/${TRIP_ID}/members` as never }))
    await screen.findByRole('heading', { name: 'Members screen' })
    expect(document.querySelector('.trip-panel-header')).toBe(header)
    expect(notificationCalls).toBe(1)
    await user.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeInTheDocument()
  })
})
