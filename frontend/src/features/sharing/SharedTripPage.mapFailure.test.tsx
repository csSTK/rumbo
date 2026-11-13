import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SharedTripPage } from './SharedTripPage'

// The map chunk cannot be loaded: the page must stay usable (real LazyTripMap, only the chunk fails).
vi.mock('../map/TripMap', () => {
  throw new Error('Failed to fetch dynamically imported module')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const shared = {
  trip: { title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip' },
  days: [{ position: 0, title: null, stops: [
    { id: 's1', position: 0, kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, place: { name: 'Lisbon', longitude: -9.14, latitude: 38.72 } },
  ] }],
  legs: [],
}

describe('SharedTripPage when the map chunk fails to load', () => {
  it('keeps the page and shows the map placeholder instead of an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(shared))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><SharedTripPage token="tok" onCopied={vi.fn()} onNeedSignIn={vi.fn()} /></QueryClientProvider>)
    expect(await screen.findByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(await screen.findByRole('status')).toHaveTextContent('The map could not be loaded.')
    expect(screen.queryByText(/something went wrong/i)).toBeNull()
  })
})
