import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSnapshot, setPlaceMarkers } from '../assistant/mapChannel'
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
const stop = (id: string, name: string, lng: number): SeedStop => ({
  id, position: 0, place_id: `p-${id}`, place: { id: `p-${id}`, name, longitude: lng, latitude: 38, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
})
const day = (id: string, position: number, stops: SeedStop[]): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, stay_id: null, version: 1, stops }) as SeedDay

const publish = vi.fn<(data: TripMapData | null) => void>()
const last = () => publish.mock.calls.filter((c) => c[0] !== null).at(-1)![0]!
const stopNames = () => last().markers.filter((m) => !m.stay && !m.lodging).map((m) => m.name).sort()

function renderPage(dayId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ui = (d?: string) => (
    <QueryClientProvider client={client}>
      <TripMapProvider value={{ publish }}>
        <TripPage tripId={T} overview openDayId={d} />
      </TripMapProvider>
    </QueryClientProvider>
  )
  const view = render(ui(dayId))
  return (d?: string) => view.rerender(ui(d))
}

beforeEach(async () => {
  publish.mockClear()
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
  await seedItinerary(trip, 'owner', [day('d1', 0, [stop('s1', 'Belem', -9.2)]), day('d2', 1, [stop('s2', 'Porto Ribeira', -8.6)])])
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the day param opens a day', () => {
  it('opens the day with that id from the local store', async () => {
    renderPage('d2')
    await vi.waitFor(() => expect(stopNames()).toEqual(['Porto Ribeira']), { timeout: 5000 })
  })

  it('opens no day for an unknown id', async () => {
    renderPage('nope')
    await screen.findByRole('button', { name: 'Day 2' }, { timeout: 5000 })
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem', 'Porto Ribeira']))
  })

  it('opens no day without a param', async () => {
    renderPage()
    await screen.findByRole('button', { name: 'Day 2' }, { timeout: 5000 })
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem', 'Porto Ribeira']))
  })

  it('follows a changed param on the same page', async () => {
    const rerender = renderPage('d1')
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem']), { timeout: 5000 })
    rerender('d2')
    await vi.waitFor(() => expect(stopNames()).toEqual(['Porto Ribeira']))
  })

  it('opens the same day again after the param was gone', async () => {
    const rerender = renderPage('d1')
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem']), { timeout: 5000 })
    rerender()
    const row = await screen.findByRole('button', { name: 'Day 2' }, { timeout: 5000 })
    act(() => row.click())
    await vi.waitFor(() => expect(stopNames()).toEqual(['Porto Ribeira']))
    rerender('d1')
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem']))
  })
})

describe('an indoor idea marker belongs to the day it arrived with', () => {
  const marker = { id: 'p1', name: 'Oceanario', lat: 1, lon: 2 }

  it('stays on arrival and is cleared when another day is opened', async () => {
    setPlaceMarkers([marker])
    renderPage('d1')
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem']), { timeout: 5000 })
    expect(getSnapshot().places).not.toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }, { timeout: 5000 }))
    await vi.waitFor(() => expect(getSnapshot().places).toBeNull())
  })

  it('is cleared when the day sheet is closed', async () => {
    setPlaceMarkers([marker])
    renderPage('d1')
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem']), { timeout: 5000 })
    expect(getSnapshot().places).not.toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: 5000 }))
    await vi.waitFor(() => expect(getSnapshot().places).toBeNull())
  })
})
