import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TripPage } from './TripPage'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))

afterEach(() => vi.unstubAllGlobals())

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
  role: 'owner',
}

function stop(id: string, name: string, lng: number, lat: number, position: number) {
  return {
    id,
    day_id: 'x',
    position,
    place_id: `p-${id}`,
    place: { id: `p-${id}`, name, longitude: lng, latitude: lat, country_code: 'PT' },
    kind: 'sight',
    planned_arrival: null,
    planned_departure: null,
    duration_minutes: null,
    notes: null,
    source: 'manual',
    version: 1,
    created_at: trip.created_at,
    updated_at: trip.updated_at,
  }
}

function day(id: string, position: number, stops: ReturnType<typeof stop>[], overnight: string | null = null) {
  return {
    id,
    trip_id: TRIP_ID,
    position,
    title: null,
    notes: null,
    overnight_stop_id: overnight,
    version: 1,
    created_at: trip.created_at,
    updated_at: trip.updated_at,
    stops,
  }
}

function stubApi(days: object[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url === `/api/trips/${TRIP_ID}`) return Promise.resolve(Response.json(trip))
      if (url === `/api/trips/${TRIP_ID}/days`) return Promise.resolve(Response.json(days))
      return Promise.resolve(Response.json({ code: 'nf', message: url }, { status: 404 }))
    }),
  )
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <TripPage tripId={TRIP_ID} />
    </QueryClientProvider>,
  )
}

describe('TripPage map', () => {
  it('links to the members screen', async () => {
    stubApi([])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Members' })).toHaveAttribute(
      'href',
      '/trips/$tripId/members',
    )
  })

  it('shows every stop of the trip first, then only the selected day', async () => {
    stubApi([
      day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0), stop('s2', 'Sintra', -9.4, 38.8, 1)], 's2'),
      day('d2', 1, [stop('s3', 'Faro', -7.9, 37.0, 0)]),
    ])
    renderPage()
    expect(await screen.findByRole('img', { name: 'Lisbon' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Faro' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Day 2' }))
    expect(screen.queryByRole('img', { name: 'Lisbon' })).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Faro' })).toHaveAttribute('data-destination')

    await userEvent.click(screen.getByRole('button', { name: 'Day 1' }))
    expect(screen.getByRole('img', { name: 'Sintra' })).toHaveAttribute('data-destination')
    expect(screen.getByRole('img', { name: 'Lisbon' })).not.toHaveAttribute('data-destination')
  })

  it('uses the last stop as destination when the day has no overnight stop', async () => {
    stubApi([day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0), stop('s2', 'Sintra', -9.4, 38.8, 1)])])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(screen.getByRole('img', { name: 'Sintra' })).toHaveAttribute('data-destination')
  })
})
