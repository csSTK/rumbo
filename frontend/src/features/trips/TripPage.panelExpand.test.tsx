import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TripPage } from './TripPage'
import { TripMapProvider, type TripMapData } from './TripMapContext'
import { seedItinerary, type SeedDay, type SeedStop } from './testSeed'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
}))

const T = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: T, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
const stop: SeedStop = {
  id: 's1', position: 0, place_id: 'p-s1', place: { id: 'p-s1', name: 'Belem', longitude: -9.2, latitude: 38, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
}
const d1 = { id: 'd1', trip_id: T, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [stop] } as SeedDay

function stubDesktop(matches: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: matches && q.includes('min-width'), addEventListener: () => {}, removeEventListener: () => {} }))
}
const page = () => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <TripPage tripId={T} overview />
  </QueryClientProvider>
)

beforeEach(async () => {
  localStorage.clear()
  await seedItinerary(trip, 'owner', [d1])
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('desktop panel expand', () => {
  it('is compact by default: the opened day stays under its row in the list', async () => {
    stubDesktop(true)
    render(page())
    const toggle = await screen.findByRole('button', { name: 'Expand panel' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(document.querySelector('.trip-page')).not.toHaveAttribute('data-expanded')
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(screen.queryByRole('region', { name: 'Day details' })).toBeNull()
    expect(within(document.querySelector('.itinerary') as HTMLElement).getByText('Belem')).toBeInTheDocument()
  })

  it('expands to list and opened day side by side, and collapses back', async () => {
    stubDesktop(true)
    render(page())
    await userEvent.click(await screen.findByRole('button', { name: 'Expand panel' }))
    expect(document.querySelector('.trip-page')).toHaveAttribute('data-expanded')
    const collapse = screen.getByRole('button', { name: 'Collapse panel' })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const list = document.querySelector('.itinerary') as HTMLElement
    const detail = screen.getByRole('region', { name: 'Day details' })
    expect(list).not.toContainElement(detail)
    expect(within(detail).getByText('Belem')).toBeInTheDocument()
    expect(within(list).queryByText('Belem')).toBeNull()
    await userEvent.click(collapse)
    expect(screen.queryByRole('region', { name: 'Day details' })).toBeNull()
    expect(within(document.querySelector('.itinerary') as HTMLElement).getByText('Belem')).toBeInTheDocument()
  })

  it('remembers the choice after a reload', async () => {
    stubDesktop(true)
    const first = render(page())
    await userEvent.click(await screen.findByRole('button', { name: 'Expand panel' }))
    first.unmount()
    render(page())
    expect(await screen.findByRole('button', { name: 'Collapse panel' })).toBeInTheDocument()
    expect(document.querySelector('.trip-page')).toHaveAttribute('data-expanded')
  })

  it('has no expand toggle on the phone, whatever was stored', async () => {
    localStorage.setItem('rumbo:trip-panel-expanded', '1')
    stubDesktop(false)
    render(page())
    await screen.findByRole('button', { name: 'Day 1' })
    expect(screen.queryByRole('button', { name: /panel$/ })).toBeNull()
    expect(document.querySelector('.trip-page')).not.toHaveAttribute('data-expanded')
  })
})

describe('desktop panel expand and the map', () => {
  it('points the toggle at the panel it resizes', async () => {
    stubDesktop(true)
    render(page())
    const toggle = await screen.findByRole('button', { name: 'Expand panel' })
    const target = document.getElementById(toggle.getAttribute('aria-controls') ?? '')
    expect(target).toBe(document.querySelector('.trip-page'))
  })

  it('hands the map the wider inset once the panel is expanded', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('min-width') || q.includes('reduce'), addEventListener: () => {}, removeEventListener: () => {} }))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { width: this.closest('.trip-page')?.hasAttribute('data-expanded') ? 800 : 400, bottom: 0 } as DOMRect
    })
    const publish = vi.fn<(data: TripMapData | null) => void>()
    const left = () => publish.mock.calls.filter((c) => c[0]).at(-1)![0]!.inset.left
    render(<TripMapProvider value={{ publish }}>{page()}</TripMapProvider>)
    await screen.findByRole('button', { name: 'Day 1' })
    await vi.waitFor(() => expect(left()).toBe(400))
    await userEvent.click(screen.getByRole('button', { name: 'Expand panel' }))
    await vi.waitFor(() => expect(left()).toBe(800))
  })
})
