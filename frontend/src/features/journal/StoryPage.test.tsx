import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db, type SyncedRow } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { seedItinerary, type SeedDay, type SeedStop } from '../trips/testSeed'
import { useSyncExternalStore } from 'react'
import { StoryPage } from './StoryPage'
import { snapshotRoute } from './routeSnapshot'
import { layoutDay } from './photobookLayout'

const native = vi.hoisted(() => ({ value: false }))
vi.mock('../../shared/native/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/native/platform')>()),
  isNative: () => native.value,
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))
// Lets a test hold the legs back (as if the local read were still running) and release them later.
const legsGate = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const gate = {
    held: false,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } },
    snapshot: () => gate.held,
    set(held: boolean) { gate.held = held; listeners.forEach((l) => l()) },
  }
  return gate
})
vi.mock('../trips/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../trips/hooks')>()
  return {
    ...actual,
    useLegs: (tripId: string) => {
      const legs = actual.useLegs(tripId)
      const held = useSyncExternalStore(legsGate.subscribe, legsGate.snapshot)
      return held ? undefined : legs
    },
  }
})
vi.mock('./routeSnapshot', () => ({ snapshotRoute: vi.fn(() => Promise.resolve('data:image/png;base64,AAAA')) }))
vi.mock('./photobookLayout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./photobookLayout')>()
  return { ...actual, layoutDay: vi.fn(actual.layoutDay) }
})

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
const photo = (id: string, dayId: string, caption: string | null = null, width = 1, height = 1, createdAt = 'x') => ({
  id, day_id: dayId, uploader_user_id: 'u1', width, height, taken_at: null, caption, content_type: 'image/png', created_at: createdAt,
})
const at = (n: number) => `2026-11-09T10:00:0${n}Z`
const pagesOf = (container: Element) => Array.from(container.querySelectorAll('.story__page'))

interface Backend { tracks?: Record<string, unknown>; photos?: Record<string, unknown[]> }
function stubFetch({ tracks = {}, photos = {} }: Backend = {}) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/track-days')) return Promise.resolve(Response.json({ day_ids: Object.keys(tracks) }))
    const m = /days\/([^/]+)\/(photos|track)$/.exec(url)
    if (m?.[2] === 'photos') return Promise.resolve(Response.json(photos[m[1]] ?? []))
    if (m?.[2] === 'track' && tracks[m[1]]) return Promise.resolve(Response.json(tracks[m[1]]))
    return Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))
  }))
}

async function entry(dayId: string, text: string) {
  await db.journal_entries.put({ id: `e-${dayId}`, version: 1, deleted_at: null, day_id: dayId, author_user_id: 'u1', text } as SyncedRow)
}

async function renderStory(days: SeedDay[], backend: Backend = {}, legs: Record<string, unknown>[] = [], language: 'en' | 'de' | 'es' | 'fr' = 'en', notes: Record<string, string> = {}) {
  await seedItinerary(trip, 'owner', days, legs)
  for (const [dayId, text] of Object.entries(notes)) await entry(dayId, text)
  stubFetch(backend)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <StoryPage tripId={TRIP} />
    </QueryClientProvider>,
    { language },
  )
}

beforeEach(() => {
  native.value = false
  vi.mocked(snapshotRoute).mockReset().mockImplementation(() => Promise.resolve('data:image/png;base64,AAAA'))
})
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
    await waitFor(() => expect(screen.getAllByRole('img', { name: /Map of day/ })).toHaveLength(2), { timeout: LOCAL_WRITE_TIMEOUT })
    const calls = vi.mocked(snapshotRoute).mock.calls.map(([input]) => input)
    expect(calls.some((c) => c.lines.length === 1 && c.lines[0].coordinates.length === 2 && c.lines[0].coordinates[0][0] === 1)).toBe(true)
    expect(calls.some((c) => c.lines.length === 1 && c.lines[0].coordinates.length === 3 && c.lines[0].coordinates[1][0] === -8.5)).toBe(true)
    expect(calls.some((c) => c.lines.length === 1 && c.lines[0].coordinates.length === 3 && c.lines[0].coordinates[1][0] === -9.2)).toBe(false)
  })

  it('draws imported tracks, not planned legs, on the cover overview map', async () => {
    const days = [day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7), stop('s2', 1, 'Sintra', -9.4, 38.8)]), day('d2', 1, [stop('s3', 0, 'Porto', -8.6, 41.1), stop('s4', 1, 'Braga', -8.4, 41.5)])]
    const legs = [
      { from_stop_id: 's1', to_stop_id: 's2', geometry: [[-9.1, 38.7], [-9.2, 38.75], [-9.4, 38.8]] },
      { from_stop_id: 's3', to_stop_id: 's4', geometry: [[-8.6, 41.1], [-8.5, 41.3], [-8.4, 41.5]] },
    ]
    await renderStory(days, { tracks: { d1: TRACK } }, legs)
    await waitFor(() => expect(screen.getByRole('img', { name: /whole trip/i })).toBeInTheDocument(), { timeout: LOCAL_WRITE_TIMEOUT })
    // Days, legs and tracks load independently, so the overview can first be drawn from partial data. Wait for the final input.
    await waitFor(() => expect(vi.mocked(snapshotRoute).mock.calls.some(([c]) => c.lines.length === 2)).toBe(true), { timeout: LOCAL_WRITE_TIMEOUT })
    const calls = vi.mocked(snapshotRoute).mock.calls.map(([input]) => input)
    const overview = calls.filter((c) => c.lines.length === 2)
    expect(overview).toHaveLength(1)
    expect(overview[0].lines.some((l) => l.coordinates.length === 2 && l.coordinates[0][0] === 1)).toBe(true)
    expect(overview[0].lines.some((l) => l.coordinates[1][0] === -8.5)).toBe(true)
    // The planned leg of the day with a track is never drawn, not even before the track query settled.
    expect(calls.some((c) => c.lines.some((l) => l.coordinates.some((pt) => pt[0] === -9.2)))).toBe(false)
  })

  it('snapshots the cover overview once, with the full input, when the legs load after the tracks', async () => {
    const days = [day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7), stop('s2', 1, 'Sintra', -9.4, 38.8)]), day('d2', 1, [stop('s3', 0, 'Porto', -8.6, 41.1), stop('s4', 1, 'Braga', -8.4, 41.5)])]
    const legs = [
      { from_stop_id: 's1', to_stop_id: 's2', geometry: [[-9.1, 38.7], [-9.2, 38.75], [-9.4, 38.8]] },
      { from_stop_id: 's3', to_stop_id: 's4', geometry: [[-8.6, 41.1], [-8.5, 41.3], [-8.4, 41.5]] },
    ]
    const overviews = () => vi.mocked(snapshotRoute).mock.calls.map(([c]) => c).filter((c) => c.points.length === 4)
    legsGate.set(true)
    try {
      await renderStory(days, { tracks: { d1: TRACK } }, legs)
      // The tracks are in once the day with a track has drawn its map; the legs are still held back.
      await waitFor(() => expect(vi.mocked(snapshotRoute).mock.calls.some(([c]) => c.lines.length === 1 && c.lines[0].coordinates[0][0] === 1)).toBe(true), { timeout: LOCAL_WRITE_TIMEOUT })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(overviews()).toHaveLength(0)
    } finally {
      legsGate.set(false)
    }
    await waitFor(() => expect(overviews().length).toBeGreaterThan(0), { timeout: LOCAL_WRITE_TIMEOUT })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(overviews()).toHaveLength(1)
    expect(overviews()[0].lines).toHaveLength(2)
  })

  it('renders without a map image when the snapshot fails', async () => {
    vi.mocked(snapshotRoute).mockResolvedValue(null)
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    expect(await screen.findByText('Lisbon')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('credits OpenStreetMap contributors and OpenFreeMap once a map is shown', async () => {
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    await screen.findByRole('img', { name: /Map of day/ })
    expect(screen.getByText('© OpenStreetMap contributors, OpenFreeMap')).toBeInTheDocument()
  })

  it.each([
    ['de', '© OpenStreetMap-Mitwirkende, OpenFreeMap'],
    ['es', '© colaboradores de OpenStreetMap, OpenFreeMap'],
    ['fr', '© contributeurs d’OpenStreetMap, OpenFreeMap'],
  ] as const)('shows the map credit in %s', async (language, text) => {
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])], {}, [], language)
    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('shows no map credit when no map rendered', async () => {
    vi.mocked(snapshotRoute).mockResolvedValue(null)
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    expect(await screen.findByText('Lisbon')).toBeInTheDocument()
    expect(screen.queryByText(/OpenStreetMap/)).not.toBeInTheDocument()
  })

  it('replaces the print button by a hint in the native apps, which cannot print', async () => {
    native.value = true
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined)
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    expect(await screen.findByText('Lisbon')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save as PDF' })).not.toBeInTheDocument()
    expect(screen.getByText('To save the story as a PDF, open this trip in your browser and print it from there.')).toBeInTheDocument()
    expect(print).not.toHaveBeenCalled()
  })

  it('prints through the Save as PDF button', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined)
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    const button = await screen.findByRole('button', { name: 'Save as PDF' })
    await waitFor(() => expect(button).toBeEnabled(), { timeout: LOCAL_WRITE_TIMEOUT })
    await userEvent.click(button)
    expect(print).toHaveBeenCalledOnce()
    expect(screen.getByRole('link', { name: 'Back to trip' })).toHaveAttribute('href', '/trips/$tripId')
  })

  it('speaks German', async () => {
    await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])], {}, [], 'de')
    expect(await screen.findByRole('heading', { name: 'Tag 1' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Als PDF speichern' })).toBeEnabled()
    expect(screen.getByText('1. Juni – 4. Juni 2027')).toBeInTheDocument()
  })

  describe('photobook pages', () => {
    const stops = [stop('s1', 0, 'Lisbon', -9.1, 38.7)]

    it('puts the first landscape photo on the cover, skipping a leading portrait', async () => {
      const photos = { d1: [photo('pp', 'd1', null, 2, 3, at(1)), photo('pl', 'd1', 'Wide one', 3, 2, at(2))] }
      await renderStory([day('d1', 0, stops)], { photos })
      const cover = await waitFor(() => {
        const el = document.querySelector('.story__cover')
        expect(el).not.toBeNull()
        return el as HTMLElement
      }, { timeout: LOCAL_WRITE_TIMEOUT })
      const hero = await within(cover).findByRole('img', { name: 'Cover photo' })
      expect(hero).toHaveAttribute('src', `/api/trips/${TRIP}/photos/pl/file`)
      expect(within(cover).getByRole('heading', { level: 1, name: 'Portugal' })).toBeInTheDocument()
      expect(within(cover).getByText('Jun 1 – Jun 4, 2027')).toBeInTheDocument()
      expect(await within(cover).findByRole('img', { name: 'Map of the whole trip' })).toBeInTheDocument()
    })

    it('has no cover photo when no photo is landscape', async () => {
      await renderStory([day('d1', 0, stops)], { photos: { d1: [photo('pp', 'd1', null, 2, 3)] } })
      await screen.findByText('Lisbon')
      expect(screen.queryByRole('img', { name: 'Cover photo' })).not.toBeInTheDocument()
    })

    it('lays a day without photos out as one text page', async () => {
      await renderStory([day('d1', 0, stops)], {}, [], 'en', { d1: 'Slow morning' })
      await screen.findByText('Slow morning')
      const pages = pagesOf(document.body)
      expect(pages.map((p) => p.getAttribute('data-layout'))).toEqual(['cover', 'text'])
      expect(within(pages[1] as HTMLElement).getByRole('heading', { level: 2, name: 'Day 1' })).toBeInTheDocument()
    })

    it('splits five photos over two pages and shows the day text only on the first', async () => {
      const photos = { d1: [1, 2, 3, 4, 5].map((n) => photo(`p${n}`, 'd1', n === 4 ? 'Fourth' : null, 3, 2, at(n))) }
      await renderStory([day('d1', 0, stops)], { photos }, [], 'en', { d1: 'Long day' })
      await screen.findByText('Long day')
      await waitFor(() => expect(pagesOf(document.body)).toHaveLength(3), { timeout: LOCAL_WRITE_TIMEOUT })
      const [, first, second] = pagesOf(document.body) as HTMLElement[]
      expect(first.getAttribute('data-layout')).toBe('one-two')
      expect(second.getAttribute('data-layout')).toBe('pair')
      expect(second.getAttribute('data-direction')).toBe('column')
      expect(first.querySelectorAll('figure')).toHaveLength(3)
      expect(second.querySelectorAll('figure')).toHaveLength(2)
      expect(within(first).getByText('Long day')).toBeInTheDocument()
      expect(within(second).queryByText('Long day')).not.toBeInTheDocument()
      expect(within(second).queryByRole('heading', { level: 2 })).not.toBeInTheDocument()
      expect(within(second).getByText('Fourth')).toBeInTheDocument()
      expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1)
    })

    it('puts a long day text on its own sheet and keeps every photo', async () => {
      const photos = { d1: [1, 2, 3].map((n) => photo(`p${n}`, 'd1', null, 3, 2, at(n))) }
      await renderStory([day('d1', 0, stops)], { photos }, [], 'en', { d1: 'Very long note. '.repeat(60) })
      await waitFor(() => expect(pagesOf(document.body)).toHaveLength(3), { timeout: LOCAL_WRITE_TIMEOUT })
      const [, textPage, photoPage] = pagesOf(document.body) as HTMLElement[]
      expect(textPage.getAttribute('data-layout')).toBe('text')
      expect(within(textPage).getByRole('heading', { level: 2, name: 'Day 1' })).toBeInTheDocument()
      expect(textPage.querySelectorAll('figure')).toHaveLength(0)
      expect(photoPage.getAttribute('data-layout')).toBe('one-two')
      expect(photoPage.querySelectorAll('figure img')).toHaveLength(3)
      expect(within(photoPage).queryByRole('heading')).not.toBeInTheDocument()
    })

    it('keeps a short text on the first photo page', async () => {
      await renderStory([day('d1', 0, stops)], { photos: { d1: [photo('p1', 'd1', null, 3, 2)] } }, [], 'en', { d1: 'Short' })
      await screen.findByText('Short')
      expect(pagesOf(document.body)).toHaveLength(2)
    })

    it('keeps Save as PDF disabled as Preparing until maps and images have loaded', async () => {
      await renderStory([day('d1', 0, stops)], { photos: { d1: [photo('p1', 'd1', 'Sunset')] } })
      const preparing = await screen.findByRole('button', { name: 'Preparing…' })
      expect(preparing).toBeDisabled()
      const img = await screen.findByRole('img', { name: 'Sunset' })
      expect(screen.getByRole('button', { name: 'Preparing…' })).toBeDisabled()
      fireEvent.load(img)
      expect(await screen.findByRole('button', { name: 'Save as PDF' })).toBeEnabled()
    })

    it('stops waiting for an image that failed to load', async () => {
      await renderStory([day('d1', 0, stops)], { photos: { d1: [photo('p1', 'd1', 'Sunset')] } })
      fireEvent.error(await screen.findByRole('img', { name: 'Sunset' }))
      expect(await screen.findByRole('button', { name: 'Save as PDF' })).toBeEnabled()
    })

    it('does not hold printing back when the photo request failed', async () => {
      vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
      await seedItinerary(trip, 'owner', [day('d1', 0, stops)], [])
      const client = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 60_000 } } })
      await renderWithI18n(<QueryClientProvider client={client}><StoryPage tripId={TRIP} /></QueryClientProvider>, { language: 'en' })
      expect(await screen.findByRole('button', { name: 'Save as PDF' })).toBeEnabled()
    })

    it('stays disabled while a map snapshot is pending', async () => {
      let finish: (url: string | null) => void = () => undefined
      vi.mocked(snapshotRoute).mockReturnValue(new Promise((resolve) => { finish = resolve }))
      await renderStory([day('d1', 0, stops)])
      expect(await screen.findByRole('button', { name: 'Preparing…' })).toBeDisabled()
      finish(null)
      expect(await screen.findByRole('button', { name: 'Save as PDF' })).toBeEnabled()
    })
  })
})

describe('StoryPage print rules', () => {
  const printStyles = () => Array.from(document.head.querySelectorAll('style[data-story-print]'))

  it('has no print rules before the story is opened', () => {
    expect(printStyles()).toHaveLength(0)
  })

  it('adds the A4 print rules while the story is open and removes them when it closes', async () => {
    const view = await renderStory([day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])])
    expect(printStyles()).toHaveLength(1)
    view.unmount()
    expect(printStyles()).toHaveLength(0)
  })

  it('has exactly one set of print rules after leaving the story and coming back', async () => {
    const days = [day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)])]
    const first = await renderStory(days)
    first.unmount()
    expect(printStyles()).toHaveLength(0)
    await renderStory(days)
    expect(printStyles()).toHaveLength(1)
  })

  it('does not lay out the photos again on an unrelated re-render', async () => {
    const days = [day('d1', 0, [stop('s1', 0, 'Lisbon', -9.1, 38.7)]), day('d2', 1, [stop('s2', 0, 'Porto', -8.6, 41.1)])]
    const backend = { photos: { d1: [photo('p1', 'd1', null, 2, 1)], d2: [photo('p2', 'd2', null, 1, 1)] } }
    await seedItinerary(trip, 'owner', days, [])
    stubFetch(backend)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const ui = () => (
      <QueryClientProvider client={client}>
        <StoryPage tripId={TRIP} />
      </QueryClientProvider>
    )
    const view = await renderWithI18n(ui(), { language: 'en' })
    await waitFor(() => expect(document.querySelector('.story__hero')).not.toBeNull())
    // Overview plus one map per day: the snapshots have resolved, so no later state change comes from them.
    await waitFor(() => expect(document.querySelectorAll('img.story__map')).toHaveLength(3))
    const before = vi.mocked(layoutDay).mock.calls.length
    expect(before).toBeGreaterThan(0)
    view.rerender(ui())
    expect(vi.mocked(layoutDay).mock.calls.length).toBe(before)
  })
})
