import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { TripPage } from './TripPage'
import { TripMapProvider, type TripMapData } from './TripMapContext'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'
import { seedItinerary, type SeedDay, type SeedStop } from './testSeed'
import type { MapMarker } from '../map/TripMap'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
}))
// The launchers open sheets that cover the day sheet; stand-ins let a test open and close them.
vi.mock('../assistant/AssistantLauncher', () => ({
  AssistantLauncher: ({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) => (
    <>
      <button type="button" onClick={() => onOpenChange?.(true)}>open chat</button>
      <button type="button" onClick={() => onOpenChange?.(false)}>close chat</button>
    </>
  ),
}))
vi.mock('../planner/PlannerLauncher', () => ({
  PlannerLauncher: ({ onOpenChange, onPreview }: { onOpenChange?: (open: boolean) => void; onPreview: (m: MapMarker[]) => void }) => (
    <>
      <button type="button" onClick={() => onOpenChange?.(true)}>open planner</button>
      <button type="button" onClick={() => onOpenChange?.(false)}>close planner</button>
      <button type="button" onClick={() => onPreview([{ id: 'prop', name: 'Draft stop', lngLat: [-7, 37], destination: false, proposed: true }])}>preview</button>
      <button type="button" onClick={() => onPreview([])}>clear preview</button>
    </>
  ),
}))

const T = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: T, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
const stop = (id: string, name: string, lng: number, position: number): SeedStop => ({
  id, position, place_id: `p-${id}`, place: { id: `p-${id}`, name, longitude: lng, latitude: 38, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
})
const day = (id: string, position: number, stay: string, stops: SeedStop[]): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, stay_id: stay, version: 1, stops }) as SeedDay
const place = (id: string, name: string, lng: number) => ({
  id, version: 1, deleted_at: null, name, longitude: lng, latitude: 38, address: null, country_code: 'PT', timezone: null, category: 'city',
})
const stayRow = (id: string, place_id: string, position: number) => ({ id, version: 1, trip_id: T, place_id, position, nights: 1, notes: null, deleted_at: null })

const publish = vi.fn<(data: TripMapData | null) => void>()
const last = () => publish.mock.calls.filter((c) => c[0] !== null).at(-1)![0]!
const pin = (id: string) => last().markers.find((m) => m.id === id)!
const scrolled = vi.fn()

async function renderPage(stays: 'one' | 'two') {
  const days = [day('d1', 0, 'A', [stop('s1', 'Belem', -9.2, 0)])]
  if (stays === 'two') days.push(day('d2', 1, 'B', [stop('s2', 'Porto Ribeira', -8.5, 0)]))
  await seedItinerary(trip, 'owner', days)
  await db.places.bulkPut([place('p-lisbon', 'Lisbon', -9.1), place('p-porto', 'Porto', -8.6)] as never[])
  await db.stays.bulkPut([stayRow('A', 'p-lisbon', 0), ...(stays === 'two' ? [stayRow('B', 'p-porto', 1)] : [])] as never[])
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TripMapProvider value={{ publish }}>
        <TripPage tripId={T} overview />
      </TripMapProvider>
    </QueryClientProvider>,
  )
  await screen.findByRole('group', { name: 'Stay Lisbon' }, { timeout: LAZY_CHUNK_TIMEOUT })
}

beforeEach(() => {
  publish.mockClear()
  scrolled.mockClear()
  Element.prototype.scrollIntoView = function (this: Element) { scrolled(this) }
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe.each([
  ['the chat', 'open chat', 'close chat'],
  ['the planner', 'open planner', 'close planner'],
])('while %s covers the day sheet', (_name, open, close) => {
  it('leaves the stay pins display-only and drops a tap that raced the sheet closing', async () => {
    await renderPage('two')
    await vi.waitFor(() => expect(pin('stay-B').onSelect).toBeTypeOf('function'))
    const tapped = pin('stay-B').onSelect!
    // The tap and the sheet opening land in one render: the list never sees the request.
    act(() => {
      tapped()
      fireEvent.click(screen.getByRole('button', { name: open }))
    })
    expect(screen.queryByRole('region', { name: 'Day plan' })).not.toBeInTheDocument()
    await vi.waitFor(() => expect(last().markers.filter((m) => m.stay).every((m) => m.onSelect === undefined)).toBe(true))
    scrolled.mockClear()
    fireEvent.click(screen.getByRole('button', { name: close }))
    await screen.findByRole('group', { name: 'Stay Porto' })
    expect(screen.getByRole('group', { name: 'Stay Porto' })).not.toHaveAttribute('data-open')
    expect(scrolled).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(pin('stay-B').onSelect).toBeTypeOf('function'))
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('AI draft previews', () => {
  it('frames the draft instead of the open city and returns to the city when the preview ends', async () => {
    await renderPage('one')
    await vi.waitFor(() => expect(last().focusBbox).toEqual([-9.2, 38, -9.1, 38]))
    act(() => fireEvent.click(screen.getByRole('button', { name: 'preview' })))
    await vi.waitFor(() => expect(last().focusBbox ?? null).toBeNull())
    expect(last().markers.some((m) => m.proposed)).toBe(true)
    act(() => fireEvent.click(screen.getByRole('button', { name: 'clear preview' })))
    await vi.waitFor(() => expect(last().focusBbox).toEqual([-9.2, 38, -9.1, 38]))
  }, LAZY_CHUNK_TIMEOUT * 2)
})
