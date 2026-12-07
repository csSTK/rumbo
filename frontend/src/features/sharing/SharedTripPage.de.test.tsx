import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { SharedTripPage } from './SharedTripPage'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)

afterEach(() => {
  vi.unstubAllGlobals()
  document.head.querySelectorAll('meta[name="referrer"]').forEach((m) => m.remove())
})

const shared = {
  trip: { title: 'Portugal', start_date: '2027-05-03', end_date: '2027-05-04', travel_style: 'road_trip' },
  days: [
    {
      position: 0,
      title: 'Küste',
      stops: [
        { id: 's1', position: 0, kind: 'sight', planned_arrival: '09:30:00', planned_departure: null, duration_minutes: 60, place: { name: 'Lissabon', longitude: -9.14, latitude: 38.72 } },
        { id: 's2', position: 1, kind: 'sleep', planned_arrival: null, planned_departure: null, duration_minutes: null, place: { name: 'Faro', longitude: -7.93, latitude: 37.02 } },
      ],
    },
    { position: 1, title: null, stops: [] },
  ],
  legs: [{ from_stop_id: 's1', to_stop_id: 's2', mode: 'car', distance_m: 278000, duration_s: 10200, geometry: null }],
}

describe('SharedTripPage in German', () => {
  it('shows German labels, day names and the leg summary', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(shared))))
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SharedTripPage token="tok" onCopied={vi.fn()} onNeedSignIn={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'In meine Reisen kopieren' })).toBeInTheDocument()
    const day = screen.getByRole('region', { name: 'Tag 1: Küste' })
    expect(within(day).getByText(/09:30/)).toBeInTheDocument()
    expect(within(day).getByText(/Sehenswürdigkeit/)).toBeInTheDocument()
    expect(within(day).getByText(/278 km · .+ zum nächsten Stopp/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Tag 2' })).toBeInTheDocument()
    expect(screen.getByText('Keine Stopps geplant.')).toBeInTheDocument()
  })

  it('shows the German lodging line on its day', async () => {
    const withLodging = { ...shared, days: [{ ...shared.days[0], lodging: { name: 'Casa Azul', longitude: -7.9, latitude: 37.0 } }, shared.days[1]] }
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(withLodging))))
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SharedTripPage token="tok" onCopied={vi.fn()} onNeedSignIn={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    const day = await screen.findByRole('region', { name: 'Tag 1: Küste' })
    expect(within(day).getByText('Übernachtung bei Casa Azul')).toBeInTheDocument()
  })

  it('shows the German load error', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'x', message: 'nope' }, { status: 404 }))))
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SharedTripPage token="tok" onCopied={vi.fn()} onNeedSignIn={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByText('Dieser Link ist nicht mehr verfügbar.')).toBeInTheDocument()
  })

  it('shows German stay headers and the collapsed free days row', async () => {
    const empty = (position: number, date: string) => ({ position, date, stay_position: 0, title: null, stops: [] })
    const grouped = {
      trip: shared.trip,
      stays: [{ position: 0, nights: 3, place: { name: 'Porto', longitude: -8.6, latitude: 41.1 } }],
      days: [empty(0, '2027-05-03'), empty(1, '2027-05-04'), empty(2, '2027-05-05')],
      legs: [],
    }
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(grouped))))
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SharedTripPage token="tok" onCopied={vi.fn()} onNeedSignIn={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    const group = await screen.findByRole('group', { name: 'Porto' })
    expect(within(group).getByText(/3 Nächte/)).toBeInTheDocument()
    expect(within(group).getByRole('button', { name: /^3 freie Tage$/ })).toBeInTheDocument()
  })
})
