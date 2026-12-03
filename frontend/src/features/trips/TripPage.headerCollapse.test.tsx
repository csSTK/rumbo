import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TripPage } from './TripPage'
import { seedItinerary } from './testSeed'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
}))

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-08', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: 6000,
  daily_budget_currency: 'EUR', cover_image_url: null, version: 1,
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', role: 'owner',
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function setup() {
  await seedItinerary(trip, 'owner', [])
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const page = () => (
  <QueryClientProvider client={client()}>
    <TripPage tripId={TRIP_ID} overview />
  </QueryClientProvider>
)

describe('TripPage header collapse (phone)', () => {
  it('starts expanded with a toggle that controls the header region', async () => {
    await setup()
    render(page())
    const toggle = await screen.findByRole('button', { name: 'Collapse trip header' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const ids = (toggle.getAttribute('aria-controls') ?? '').split(' ')
    expect(ids).toHaveLength(2)
    for (const id of ids) expect(document.getElementById(id)).not.toBeNull()
    expect(screen.getByRole('link', { name: 'Members' })).toBeInTheDocument()
  })

  it('collapses to the title, hides the controls and expands again', async () => {
    await setup()
    render(page())
    await userEvent.click(await screen.findByRole('button', { name: 'Collapse trip header' }))
    const toggle = screen.getByRole('button', { name: 'Expand trip header' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Members' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Today' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit trip' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete trip' })).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    await userEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Collapse trip header' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('link', { name: 'Members' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit trip' })).toBeInTheDocument()
  })

  it('stays collapsed after a remount', async () => {
    await setup()
    const first = render(page())
    await userEvent.click(await screen.findByRole('button', { name: 'Collapse trip header' }))
    first.unmount()
    render(page())
    expect(await screen.findByRole('button', { name: 'Expand trip header' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Members' })).toBeNull()
  })

  it('reads an invalid stored value as expanded', async () => {
    localStorage.setItem('rumbo:trip-header-collapsed', 'maybe')
    await setup()
    render(page())
    expect(await screen.findByRole('button', { name: 'Collapse trip header' })).toBeInTheDocument()
  })

  it('has German accessible names', async () => {
    await setup()
    renderWithI18n(page(), { language: 'de' })
    await userEvent.click(await screen.findByRole('button', { name: 'Reisekopf einklappen' }))
    expect(screen.getByRole('button', { name: 'Reisekopf ausklappen' })).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('TripPage header collapse (trip not loaded)', () => {
  it('keeps All trips and the toggle reachable while the trip is missing', async () => {
    localStorage.setItem('rumbo:trip-header-collapsed', '1')
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
    render(page())
    expect(await screen.findByRole('link', { name: 'All trips' })).toBeInTheDocument()
  })
})

describe('TripPage header collapse (desktop)', () => {
  it('renders no toggle and keeps the header content', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await setup()
    render(page())
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.queryByRole('button', { name: /trip header/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Edit trip' })).toBeInTheDocument()
  })

  it('ignores a stored collapsed state', async () => {
    localStorage.setItem('rumbo:trip-header-collapsed', '1')
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await setup()
    render(page())
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.getByRole('button', { name: 'Edit trip' })).toBeInTheDocument()
  })
})
