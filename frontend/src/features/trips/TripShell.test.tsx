import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import 'fake-indexeddb/auto'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  RouterProvider,
} from '@tanstack/react-router'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { DayParticipants } from './day/DayParticipants'
import type { Member } from './members/api'
import { getSnapshot, setPlaceMarkers, setPreview } from '../assistant/mapChannel'
import { TripShell } from './TripShell'
import { useTripMapOwner, type TripMapData } from './TripMapContext'
import { useDayWeather } from '../weather/api'

const mapMounts = vi.hoisted(() => ({ count: 0, last: null as null | { markers: { id: string }[]; inset: { left: number } } }))
vi.mock('../map/LazyTripMap', async () => {
  const { useEffect } = await import('react')
  return {
    default: (props: { markers: { id: string }[]; inset: { left: number } }) => {
      useEffect(() => {
        mapMounts.count += 1
      }, [])
      mapMounts.last = props
      return <div data-testid="map" data-markers={props.markers.map((m) => m.id).join(',')} />
    },
  }
})

const OVERVIEW: TripMapData = {
  markers: [{ id: 'overview', name: 'o', lngLat: [0, 0], destination: false }],
  routes: [],
  transport: [],
  inset: { bottom: 0, left: 0 },
  fitBbox: null,
}
const online = vi.hoisted(() => ({ value: true }))
vi.mock('../../shared/offline/useOnlineStatus', () => ({ useOnlineStatus: () => online.value }))

const MEMBERS: Member[] = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]
function stubMembersApi() {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/trips/t1/members') return new Response(JSON.stringify(MEMBERS), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('{}', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const overviewRuns = vi.hoisted(() => ({ mounted: 0, renders: 0 }))
vi.mock('./useOverviewMap', async () => {
  const { useEffect } = await import('react')
  return {
    useOverviewMap: () => {
      overviewRuns.renders += 1
      useEffect(() => {
        overviewRuns.mounted += 1
        return () => {
          overviewRuns.mounted -= 1
        }
      }, [])
      return OVERVIEW
    },
  }
})

function stubDesktop(desktop: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: desktop, addEventListener: () => {}, removeEventListener: () => {} }))
}

function PlanStub() {
  const owner = useTripMapOwner()
  useEffect(() => {
    owner?.publish({ ...OVERVIEW, markers: [{ id: 'plan', name: 'p', lngLat: [1, 1], destination: false }], inset: { bottom: 0, left: 100 } })
    return () => owner?.publish(null)
  }, [owner])
  return <h1>Plan screen</h1>
}

function renderAt(path: string) {
  const root = createRootRoute()
  const shell = createRoute({ getParentRoute: () => root, path: '/trips/$tripId', component: function Shell() { return <TripShell tripId={shell.useParams().tripId} /> } })
  const nav = createRoute({
    getParentRoute: () => shell,
    path: '/',
    component: () => (
      <>
        <PlanStub />
        <Link to="/trips/$tripId/budget" params={{ tripId: 't1' }}>go budget</Link>
        <Link to="/trips/$tripId/story" params={{ tripId: 't1' }}>go story</Link>
      </>
    ),
  })
  const budget = createRoute({
    getParentRoute: () => shell,
    path: 'budget',
    component: () => (
      <>
        <h1>Budget screen</h1>
        <Link to="/trips/$tripId/bookings" params={{ tripId: 't1' }}>go bookings</Link>
      </>
    ),
  })
  const bookings = createRoute({
    getParentRoute: () => shell,
    path: 'bookings',
    component: () => (
      <>
        <h1>Bookings screen</h1>
        <Link to="/trips/$tripId" params={{ tripId: 't1' }}>go plan</Link>
      </>
    ),
  })
  const dayRoute = createRoute({
    getParentRoute: () => shell,
    path: 'day',
    component: () => <DayParticipants tripId="t1" dayId="d1" role="owner" />,
  })
  const weatherRoute = createRoute({ getParentRoute: () => shell, path: 'weather', component: function WeatherProbe() { return <h1>{useDayWeather('t1', 'd1')?.temp_max ?? 'no forecast'}</h1> } })
  const story = createRoute({ getParentRoute: () => shell, path: 'story', component: () => <h1>Story screen</h1> })
  const router = createRouter({
    routeTree: root.addChildren([shell.addChildren([nav, budget, bookings, story, dayRoute, weatherRoute])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

beforeEach(async () => {
  online.value = true
  await db.clearAll()
  mapMounts.count = 0
  mapMounts.last = null
  overviewRuns.mounted = 0
  overviewRuns.renders = 0
})
afterEach(() => vi.unstubAllGlobals())

describe('TripShell', () => {
  it('clears the map channel when another section is opened, but keeps an idea marker on Plan', async () => {
    stubDesktop(false)
    const user = userEvent.setup()
    renderAt('/trips/t1/budget')
    await screen.findByText('Budget screen')
    setPlaceMarkers([{ id: 'p1', name: 'Oceanario', lat: 1, lon: 2 }])
    await user.click(screen.getByRole('link', { name: 'go bookings' }))
    await screen.findByText('Bookings screen')
    await waitFor(() => expect(getSnapshot().places).toBeNull())
    setPlaceMarkers([{ id: 'p1', name: 'Oceanario', lat: 1, lon: 2 }])
    await user.click(screen.getByRole('link', { name: 'go plan' }))
    await screen.findByText('Plan screen')
    expect(getSnapshot().places).not.toBeNull()
  })

  it('clears the map channel when the trip changes while the shell stays mounted', async () => {
    stubDesktop(false)
    const router = renderAt('/trips/t1')
    await screen.findByText('Plan screen')
    setPlaceMarkers([{ id: 'p1', name: 'Oceanario', lat: 1, lon: 2 }])
    setPreview({ added: [], removed: ['s'], movedIds: [], routes: [] })
    await act(async () => void (await router.navigate({ to: '/trips/$tripId', params: { tripId: 't2' } })))
    await waitFor(() => expect(getSnapshot().places).toBeNull())
    expect(getSnapshot().preview).toBeNull()
  })

  it('clears the assistant map channel when the trip layout unmounts', async () => {
    stubDesktop(false)
    renderAt('/trips/t1/bookings')
    await screen.findByText('Bookings screen')
    setPreview({ added: [], removed: ['s'], movedIds: [], routes: [] })
    expect(getSnapshot().preview).not.toBeNull()
    cleanup()
    expect(getSnapshot().preview).toBeNull()
  })

  it('links Plan in the rail with overview so the Today auto-open does not bounce back', async () => {
    stubDesktop(true)
    renderAt('/trips/t1/budget')
    await screen.findByRole('heading', { name: 'Budget screen' })
    const plan = screen.getByRole('navigation', { name: 'Trip sections' }).querySelector('a[href^="/trips/t1"]')
    expect(plan?.getAttribute('href')).toContain('overview=true')
  })

  it('keeps Plan active on the overview URL', async () => {
    stubDesktop(true)
    renderAt('/trips/t1?overview=true')
    await screen.findByRole('heading', { name: 'Plan screen' })
    const current = screen.getByRole('navigation', { name: 'Trip sections' }).querySelector('[aria-current="page"]')
    expect(current).toHaveTextContent('Plan')
  })

  it('renders only the routed screen on the phone', async () => {
    stubDesktop(false)
    renderAt('/trips/t1/budget')
    expect(await screen.findByRole('heading', { name: 'Budget screen' })).toBeInTheDocument()
    expect(screen.queryByTestId('map')).not.toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Trip sections' })).not.toBeInTheDocument()
    expect(document.querySelector('.trip-shell')).toBeNull()
  })

  it('keeps one map instance and the rail across Plan, Budget, Bookings and Plan', async () => {
    stubDesktop(true)
    const user = userEvent.setup()
    renderAt('/trips/t1')
    await screen.findByRole('heading', { name: 'Plan screen' })
    expect(screen.getByRole('navigation', { name: 'Trip sections' })).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'go budget' }))
    await screen.findByRole('heading', { name: 'Budget screen' })
    await user.click(screen.getByRole('link', { name: 'go bookings' }))
    await screen.findByRole('heading', { name: 'Bookings screen' })
    await user.click(screen.getByRole('link', { name: 'go plan' }))
    await screen.findByRole('heading', { name: 'Plan screen' })
    expect(mapMounts.count).toBe(1)
    expect(screen.getByRole('navigation', { name: 'Trip sections' })).toBeInTheDocument()
  })

  it('shows the Plan data on the map in Plan and the whole-trip overview in other sections', async () => {
    stubDesktop(true)
    const user = userEvent.setup()
    renderAt('/trips/t1')
    await screen.findByRole('heading', { name: 'Plan screen' })
    // The Plan screen publishes its markers from an effect after it renders, so wait for them.
    await waitFor(() => expect(screen.getByTestId('map')).toHaveAttribute('data-markers', 'plan'))
    expect(mapMounts.last?.inset.left).toBe(100)
    await user.click(screen.getByRole('link', { name: 'go budget' }))
    await screen.findByRole('heading', { name: 'Budget screen' })
    await waitFor(() => expect(screen.getByTestId('map')).toHaveAttribute('data-markers', 'overview'))
  })

  it('skips the overview queries on Plan and shows no overview frame while entering it', async () => {
    stubDesktop(true)
    const user = userEvent.setup()
    renderAt('/trips/t1')
    await screen.findByRole('heading', { name: 'Plan screen' })
    await waitFor(() => expect(screen.getByTestId('map')).toHaveAttribute('data-markers', 'plan'))
    expect(overviewRuns.renders).toBe(0)
    await user.click(screen.getByRole('link', { name: 'go budget' }))
    await waitFor(() => expect(screen.getByTestId('map')).toHaveAttribute('data-markers', 'overview'))
    expect(overviewRuns.mounted).toBe(1)
    const seen: string[] = []
    const watch = new MutationObserver(() => seen.push(screen.getByTestId('map').getAttribute('data-markers') ?? ''))
    watch.observe(screen.getByTestId('map'), { attributes: true })
    await user.click(screen.getByRole('link', { name: 'go bookings' }))
    await user.click(await screen.findByRole('link', { name: 'go plan' }))
    await waitFor(() => expect(screen.getByTestId('map')).toHaveAttribute('data-markers', 'plan'))
    watch.disconnect()
    expect(seen).not.toContain('overview')
    expect(overviewRuns.mounted).toBe(0)
  })

  it('puts non-Plan sections in the panel slot and leaves Plan outside it', async () => {
    stubDesktop(true)
    const user = userEvent.setup()
    renderAt('/trips/t1')
    await screen.findByRole('heading', { name: 'Plan screen' })
    expect(document.querySelector('.trip-shell')).toHaveAttribute('data-layout', 'desktop')
    expect(document.querySelector('.trip-shell__panel')).toBeNull()
    await user.click(screen.getByRole('link', { name: 'go budget' }))
    const heading = await screen.findByRole('heading', { name: 'Budget screen' })
    expect(heading.closest('.trip-shell__panel')).not.toBeNull()
  })

  it('renders Story full width beside the rail without map and panel', async () => {
    stubDesktop(true)
    renderAt('/trips/t1/story')
    const heading = await screen.findByRole('heading', { name: 'Story screen' })
    expect(heading.closest('.trip-shell__panel')).toBeNull()
    expect(document.querySelector('.trip-shell')).toHaveAttribute('data-section', 'story')
    expect(screen.queryByTestId('map')).not.toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Trip sections' })).toBeInTheDocument()
  })

  it('marks the active rail item as the route changes', async () => {
    stubDesktop(true)
    const user = userEvent.setup()
    renderAt('/trips/t1')
    await screen.findByRole('heading', { name: 'Plan screen' })
    const current = () => screen.getByRole('navigation', { name: 'Trip sections' }).querySelector('[aria-current="page"]')
    expect(current()).toHaveTextContent('Plan')
    await user.click(screen.getByRole('link', { name: 'go budget' }))
    await screen.findByRole('heading', { name: 'Budget screen' })
    await waitFor(() => expect(current()).toHaveTextContent('Budget'))
  })

  it.each([
    ['phone', false],
    ['desktop', true],
  ])('stores the member list when the trip loads on the %s, without opening a day', async (_name, desktop) => {
    stubDesktop(desktop)
    const fetchMock = stubMembersApi()
    await db.memberships.put({ trip_id: 't1', role: 'owner' })
    renderAt('/trips/t1/budget')
    await screen.findByRole('heading', { name: 'Budget screen' })
    await waitFor(() => expect(db.getMeta('members:t1')).resolves.toEqual(MEMBERS))
    expect(fetchMock).toHaveBeenCalledWith('/api/trips/t1/members', expect.anything())
  })

  it('shows the participation row offline for a day never opened before, from the list stored at trip load', async () => {
    stubDesktop(false)
    stubMembersApi()
    await db.memberships.put({ trip_id: 't1', role: 'owner' })
    renderAt('/trips/t1/budget')
    await screen.findByRole('heading', { name: 'Budget screen' })
    await waitFor(() => expect(db.getMeta('members:t1')).resolves.toEqual(MEMBERS))
    cleanup()

    online.value = false
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    await db.memberships.put({ trip_id: 't1', role: 'owner' })
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: 't1' } as never)
    renderAt('/trips/t1/day')
    expect(await screen.findByRole('button', { name: 'Bo' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('refetches the forecast after a pulled stay change while only a non-Plan screen is mounted', async () => {
    stubDesktop(false)
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'T', start_date: '2026-12-01' } as never)
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: 't1', position: 0, stay_id: null } as never)
    let forecasts = 0
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/trips/t1/weather') {
        forecasts += 1
        return new Response(JSON.stringify([{ day_id: 'd1', date: '2026-12-01', temp_max: 20 + forecasts }]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderAt('/trips/t1/weather')
    await screen.findByText('21')
    await db.days.update('d1', { stay_id: 's2', version: 2 })
    await screen.findByText('22')
  })
})
