import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { seedItinerary, type SeedDay } from './testSeed'
import { TripPage } from './TripPage'

// The map chunk cannot be loaded: the page must stay usable (real LazyTripMap, only the chunk fails).
vi.mock('../map/TripMap', () => {
  throw new Error('Failed to fetch dynamically imported module')
})
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
}))

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const stamp = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: stamp, updated_at: stamp, role: 'owner',
}
const place = { id: 'p-s1', name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT' }
const days = [{
  id: 'd1', trip_id: TRIP_ID, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, created_at: stamp, updated_at: stamp,
  stops: [{ id: 's1', day_id: 'd1', position: 0, place_id: 'p-s1', place, kind: 'sight', planned_arrival: null, planned_departure: null,
    duration_minutes: null, notes: null, source: 'manual', version: 1, created_at: stamp, updated_at: stamp }],
}]

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await seedItinerary(trip, 'owner', structuredClone(days) as SeedDay[], [])
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await db.clearAll()
})

describe('TripPage when the map chunk fails to load', () => {
  it('keeps the page and shows the map placeholder instead of an error', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><TripPage tripId={TRIP_ID} /></QueryClientProvider>)
    expect(await screen.findByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(await screen.findByRole('status')).toHaveTextContent('The map could not be loaded.')
    expect(screen.queryByText(/something went wrong/i)).toBeNull()
  })
})
