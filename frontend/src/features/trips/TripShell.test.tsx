import { render, screen, waitFor } from '@testing-library/react'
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
import { TripShell } from './TripShell'
import { useTripMapOwner, type TripMapData } from './TripMapContext'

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
vi.mock('./useOverviewMap', () => ({ useOverviewMap: () => OVERVIEW }))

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
  const shell = createRoute({ getParentRoute: () => root, path: '/trips/$tripId', component: () => <TripShell tripId="t1" /> })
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
  const story = createRoute({ getParentRoute: () => shell, path: 'story', component: () => <h1>Story screen</h1> })
  const router = createRouter({
    routeTree: root.addChildren([shell.addChildren([nav, budget, bookings, story])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  render(<RouterProvider router={router} />)
  return router
}

beforeEach(() => {
  mapMounts.count = 0
  mapMounts.last = null
})
afterEach(() => vi.unstubAllGlobals())

describe('TripShell', () => {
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
    expect(screen.getByTestId('map')).toHaveAttribute('data-markers', 'plan')
    expect(mapMounts.last?.inset.left).toBe(100)
    await user.click(screen.getByRole('link', { name: 'go budget' }))
    await screen.findByRole('heading', { name: 'Budget screen' })
    expect(screen.getByTestId('map')).toHaveAttribute('data-markers', 'overview')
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
})
