import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, type SyncedRow } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { seedItinerary, type SeedDay, type SeedStop } from '../trips/testSeed'
import { StoryPage } from './StoryPage'
import { snapshotRoute } from './routeSnapshot'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))
vi.mock('./routeSnapshot', () => ({ snapshotRoute: vi.fn(() => Promise.resolve('data:image/png;base64,AAAA')) }))

const TRIP = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-04', travel_style: 'road_trip',
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
}
const stop = (id: string, position: number, name: string, lon: number, lat: number): SeedStop => ({
  id, position, place_id: `pl-${id}`, place: { id: `pl-${id}`, name, longitude: lon, latitude: lat, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
})
const day = (id: string, position: number, stops: SeedStop[] = []): SeedDay => ({
  id, trip_id: TRIP, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops,
})
const TRACK = { id: 't1', day_id: 'd1', point_count: 2, source: 'gpx', created_at: 'x', geometry: { type: 'LineString', coordinates: [[1, 1], [2, 2]] } }
const photo = (id: string, dayId: string, caption: string | null = null) => ({
  id, day_id: dayId, uploader_user_id: 'u1', width: 1, height: 1, taken_at: null, caption, content_type: 'image/png', created_at: 'x',
})

interface Backend { tracks?: Record<string, unknown>; photos?: Record<string, unknown[]> }
function stubFetch({ tracks = {}, photos = {} }: Backend = {}) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const m = /days\/([^/]+)\/(photos|track)$/.exec(url)
    if (m?.[2] === 'photos') return Promise.resolve(Response.json(photos[m[1]] ?? []))
    if (m?.[2] === 'track' && tracks[m[1]]) return Promise.resolve(Response.json(tracks[m[1]]))
    return Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))
  }))
}

async function entry(dayId: string, text: string) {
  await db.journal_entries.put({ id: `e-${dayId}`, version: 1, deleted_at: null, day_id: dayId, author_user_id: 'u1', text } as SyncedRow)
}

async function renderStory(days: SeedDay[], backend: Backend = {}, legs: Record<string, unknown>[] = [], language: 'en' | 'de' = 'en', notes: Record<string, string> = {}) {
  await seedItinerary(trip, 'owner', days, legs)
  for (const [dayId, text] of Object.entries(notes)) await entry(dayId, text)
  stubFetch(backend)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  renderWithI18n(
    <QueryClientProvider client={client}>
      <StoryPage tripId={TRIP} />
    </QueryClientProvider>,
    { language },
  )
}

beforeEach(() => vi.mocked(snapshotRoute).mockClear())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('StoryPage', () => {
  it('shows the cover and one section per day with date, stops, note and photos', async () => {
    const days = [day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)]), day('d2', 1, [stop('s2', 0, 'Porto', -8.6, 41.1)])]
    await renderStory(days, { photos: { d2: [photo('p1', 'd2', 'Sunset')] } }, [], 'en', { d1: 'Great pastries' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Portugal' })).toBeInTheDocument()
    expect(screen.getByText('Jun 1 – Jun 4, 2027')).toBeInTheDocument()
    const sections = await screen.findAllByRole('region')
    expect(sections.map((s) => s.querySelector('h2')?.textContent)).toEqual(['Day 1', 'Day 2'])
    expect(screen.getByText('Jun 2, 2027')).toBeInTheDocument()
    expect(await screen.findByText('Great pastries')).toBeInTheDocument()
    expect(screen.getByText('Lisbon')).toBeInTheDocument()
    expect(await screen.findByRole('img', { name: 'Sunset' })).toHaveAttribute('src', `/api/trips/${TRIP}/photos/p1/file`)
    expect(await screen.findByRole('img', { name: 'Map of day 1' })).toBeInTheDocument()
  })

  it('skips days with nothing to show', async () => {
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)]), day('d2', 1), day('d3', 2)], {}, [], 'en', { d3: '   ' })
    await screen.findByText('Lisbon')
    expect(screen.getAllByRole('region')).toHaveLength(1)
    expect(screen.queryByText('Day 2')).not.toBeInTheDocument()
    expect(screen.queryByText('Day 3')).not.toBeInTheDocument()
  })

  it('keeps a day that only has an imported track', async () => {
    await renderStory([day('d1', 0)], { tracks: { d1: TRACK } })
    expect(await screen.findByText('Day 1')).toBeInTheDocument()
  })

  it('draws the imported track instead of the planned legs', async () => {
    const days = [day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7), stop('s2', 1, 'Sintra', -9.4, 38.8)]), day('d2', 1, [stop('s3', 0, 'Porto', -8.6, 41.1), stop('s4', 1, 'Braga', -8.4, 41.5)])]
    const legs = [
      { from_stop_id: 's1', to_stop_id: 's2', geometry: [[-9.1, 38.7], [-9.2, 38.75], [-9.4, 38.8]] },
      { from_stop_id: 's3', to_stop_id: 's4', geometry: [[-8.6, 41.1], [-8.5, 41.3], [-8.4, 41.5]] },
    ]
    await renderStory(days, { tracks: { d1: TRACK } }, legs)
    await waitFor(() => expect(screen.getAllByRole('img', { name: /Map of day/ })).toHaveLength(2))
    const calls = vi.mocked(snapshotRoute).mock.calls.map(([input]) => input)
    expect(calls.some((c) => c.lines.length === 1 && c.lines[0].coordinates.length === 2 && c.lines[0].coordinates[0][0] === 1)).toBe(true)
    expect(calls.some((c) => c.lines.length === 1 && c.lines[0].coordinates.length === 3 && c.lines[0].coordinates[1][0] === -8.5)).toBe(true)
    expect(calls.some((c) => c.lines.length === 1 && c.lines[0].coordinates.length === 3 && c.lines[0].coordinates[1][0] === -9.2)).toBe(false)
  })

  it('renders without a map image when the snapshot fails', async () => {
    vi.mocked(snapshotRoute).mockResolvedValue(null)
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    expect(await screen.findByText('Lisbon')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('prints through the Save as PDF button', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined)
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    await userEvent.click(await screen.findByRole('button', { name: 'Save as PDF' }))
    expect(print).toHaveBeenCalledOnce()
    expect(screen.getByRole('link', { name: 'Back to trip' })).toHaveAttribute('href', '/trips/$tripId')
  })

  it('speaks German', async () => {
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])], {}, [], 'de')
    expect(await screen.findByRole('heading', { name: 'Tag 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Als PDF speichern' })).toBeInTheDocument()
    expect(screen.getByText('1. Juni – 4. Juni 2027')).toBeInTheDocument()
  })
})
