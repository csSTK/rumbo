import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockMap } from '../../test/maplibre-mock'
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

interface Call {
  method: string
  url: string
  body?: Record<string, unknown>
}

type DayJson = ReturnType<typeof day>

const SEARCH_RESULTS = [
  {
    id: 'p-porto',
    name: 'Porto',
    longitude: -8.61,
    latitude: 41.15,
    address: 'Porto, Portugal',
    country_code: 'PT',
    timezone: 'Europe/Lisbon',
    category: 'city',
  },
]

/** In-memory stand-in for the days/stops API; mutations change what the next GET returns. */
interface Routing {
  legs: unknown[]
  issues: unknown[]
}

function stubApi(
  initial: DayJson[],
  role = 'owner',
  failing: string[] = [],
  routing: Routing = { legs: [], issues: [] },
  tripOverrides: Record<string, unknown> = {},
) {
  let days = structuredClone(initial)
  const calls: Call[] = []
  const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }))
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : undefined
    if (method !== 'GET') calls.push({ method, url, body })
    if (url === `/api/trips/${TRIP_ID}`) return json({ ...trip, role, ...tripOverrides })
    if (url === `/api/trips/${TRIP_ID}/legs` && method === 'GET') return json(routing.legs)
    if (url === `/api/trips/${TRIP_ID}/feasibility`) return json(routing.issues)
    if (url === `/api/trips/${TRIP_ID}/legs/recompute`) {
      calls.push({ method, url })
      routing.legs = routing.legs.map((l) => ({
        ...(l as object),
        status: 'computed',
        distance_m: 40000,
        duration_s: 2700,
        geometry: [[-9.1, 38.7], [-9.4, 38.8]],
      }))
      return json(routing.legs)
    }
    if (url === `/api/trips/${TRIP_ID}/days` && method === 'GET') return json(days)
    if (url === `/api/trips/${TRIP_ID}/days` && method === 'POST') {
      days = [...days, day(`d${days.length + 1}`, days.length, [])]
      return json(days[days.length - 1], 201)
    }
    if (url.startsWith('/api/places/search')) return json(SEARCH_RESULTS)
    let m = url.match(/^\/api\/trips\/[^/]+\/days\/([^/]+)\/stops$/)
    if (m && method === 'POST' && failing.includes('POST')) return json({ code: 'boom', message: 'boom' }, 500)
    if (m && method === 'POST') {
      const target = days.find((d) => d.id === m![1])!
      const created = stop('new-1', 'Porto', -8.61, 41.15, target.stops.length)
      created.place_id = String(body!.place_id)
      target.stops.push(created)
      return json(created, 201)
    }
    m = url.match(/^\/api\/trips\/[^/]+\/stops\/([^/]+)$/)
    if (m && failing.includes(method)) return json({ code: 'boom', message: 'boom' }, 500)
    if (m && method === 'DELETE') {
      days.forEach((d) => (d.stops = d.stops.filter((s) => s.id !== m![1])))
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    if (m && method === 'PATCH') {
      for (const d of days) {
        const i = d.stops.findIndex((s) => s.id === m![1])
        if (i < 0) continue
        const [moved] = d.stops.splice(i, 1)
        Object.assign(moved, body)
        d.stops.splice(typeof body!.position === 'number' ? body!.position : i, 0, moved)
        d.stops.forEach((s, k) => (s.position = k))
        return json(moved)
      }
    }
    return json({ code: 'nf', message: url }, 404)
  })
  vi.stubGlobal('fetch', fn)
  return calls
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <TripPage tripId={TRIP_ID} />
    </QueryClientProvider>,
  )
}

const twoStopDay = () =>
  day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0), stop('s2', 'Sintra', -9.4, 38.8, 1)], 's2')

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
    stubApi([twoStopDay(), day('d2', 1, [stop('s3', 'Faro', -7.9, 37.0, 0)])])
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

describe('day sheet', () => {
  it('puts the day pills inside the sheet and lists the selected day stops in order', async () => {
    stubApi([twoStopDay()])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    await userEvent.click(within(sheet).getByRole('button', { name: 'Day 1' }))
    const rows = within(sheet).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('Lisbon')
    expect(rows[1]).toHaveTextContent('Sintra')
    expect(within(sheet).getByRole('button', { name: 'Resize sheet' })).toBeInTheDocument()
  })

  it('adds a day', async () => {
    const calls = stubApi([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Add day' }))
    expect(await screen.findByRole('button', { name: 'Day 2' })).toBeInTheDocument()
    expect(calls[0]).toMatchObject({ method: 'POST', url: `/api/trips/${TRIP_ID}/days` })
  })

  it('adds a stop through place search and shows it on the map', async () => {
    const calls = stubApi([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'Por')
    await userEvent.click(await screen.findByRole('button', { name: 'Add Porto' }))

    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: `/api/trips/${TRIP_ID}/days/d1/stops`,
      body: { place_id: 'p-porto' },
    })
    expect(await screen.findByRole('img', { name: 'Porto' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('removes a stop and its marker', async () => {
    const calls = stubApi([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    expect(calls).toEqual([{ method: 'DELETE', url: '/api/trips/' + TRIP_ID + '/stops/s1', body: undefined }])
    expect(screen.queryByRole('img', { name: 'Lisbon' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('reorders a stop with the keyboard and updates the list at once', async () => {
    const calls = stubApi([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Sintra' }), { key: 'ArrowUp' })
    await waitFor(() => expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Sintra'))
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('Lisbon')
    await waitFor(() =>
      expect(calls[0]).toMatchObject({ method: 'PATCH', url: `/api/trips/${TRIP_ID}/stops/s2`, body: { position: 0 } }),
    )
  })

  it('shows stop details and saves edits', async () => {
    const calls = stubApi([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Details for Sintra' }))
    const detail = screen.getByRole('region', { name: 'Stop details' })
    expect(within(detail).getByRole('heading', { name: 'Sintra' })).toBeInTheDocument()
    expect(within(detail).getByText('Sight')).toBeInTheDocument()

    await userEvent.click(within(detail).getByRole('button', { name: 'Edit' }))
    await userEvent.type(within(detail).getByLabelText('Notes'), 'Pena Palace')
    await userEvent.click(within(detail).getByRole('button', { name: 'Save' }))
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      url: `/api/trips/${TRIP_ID}/stops/s2`,
      body: { notes: 'Pena Palace' },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Back to day' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('removes a stop from its detail view', async () => {
    const calls = stubApi([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Details for Sintra' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove stop' }))
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: `/api/trips/${TRIP_ID}/stops/s2` })
    expect(await screen.findAllByRole('listitem')).toHaveLength(1)
  })

  it('restores the order and tells the user when a reorder fails', async () => {
    stubApi([twoStopDay()], 'owner', ['PATCH'])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Sintra' }), { key: 'ArrowUp' })
    expect(
      await screen.findByText('Could not save that change. Your list was restored.'),
    ).toBeInTheDocument()
    await waitFor(() => {
      const rows = screen.getAllByRole('listitem')
      expect(rows[0]).toHaveTextContent('Lisbon')
      expect(rows[1]).toHaveTextContent('Sintra')
    })
    const markers = screen.getAllByRole('img').map((m) => m.getAttribute('aria-label'))
    expect(markers).toEqual(['Lisbon', 'Sintra'])
  })

  it('brings a stop back when removing it fails', async () => {
    stubApi([twoStopDay()], 'owner', ['DELETE'])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    expect(
      await screen.findByText('Could not save that change. Your list was restored.'),
    ).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2))
    expect(screen.getByRole('img', { name: 'Lisbon' })).toBeInTheDocument()
  })

  it('shows an error when adding a stop fails', async () => {
    stubApi([twoStopDay()], 'owner', ['POST'])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'Por')
    await userEvent.click(await screen.findByRole('button', { name: 'Add Porto' }))
    expect(await screen.findByText('Could not add that. Try again.')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('is read-only for viewers', async () => {
    stubApi([twoStopDay()], 'viewer')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Add day' })).not.toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Reorder/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Details for Sintra' }))
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove stop' })).not.toBeInTheDocument()
  })
})


function leg(from: string, to: string, extra: Record<string, unknown> = {}) {
  return {
    from_stop_id: from,
    to_stop_id: to,
    status: 'computed',
    mode: 'drive',
    distance_m: 40000,
    duration_s: 2700,
    geometry: [[-9.1, 38.7], [-9.25, 38.75], [-9.4, 38.8]],
    toll_countries: [],
    ...extra,
  }
}

function issue(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { severity: 'warning', day_id: 'd1', stop_id: null, code, message, ...extra }
}

describe('route lines, stats and warnings', () => {
  it('draws computed legs on the map and counts them in the day stats', async () => {
    stubApi([twoStopDay()], 'owner', [], { legs: [leg('s1', 's2')], issues: [] })
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    await userEvent.click(within(sheet).getByRole('button', { name: 'Day 1' }))
    const stats = await within(sheet).findByRole('group', { name: 'Day stats' })
    expect(within(stats).getByText('45 min')).toBeInTheDocument()
    expect(within(stats).getByText('40 km')).toBeInTheDocument()

    const map = MockMap.instances.at(-1)!
    await waitFor(() => expect(map.sources.route?.data.features).toHaveLength(1))
    expect(map.sources.route.data.features[0].geometry.coordinates).toHaveLength(3)
    expect(map.sources.route.data.features[0].properties.computed).toBe(true)
  })

  it('shows trip totals in the trip view', async () => {
    stubApi([twoStopDay()], 'owner', [], { legs: [leg('s1', 's2')], issues: [] })
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    const stats = await within(sheet).findByRole('group', { name: 'Trip stats' })
    expect(within(stats).getByText('45 min')).toBeInTheDocument()
  })

  it('shows the daily budget chip', async () => {
    stubApi([twoStopDay()], 'owner', [], { legs: [], issues: [] }, {
      daily_budget_minor: 6000,
      daily_budget_currency: 'EUR',
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const stats = await screen.findByRole('group', { name: 'Day stats' })
    expect(within(stats).getByText(/€60\.00 \/ day/)).toBeInTheDocument()
  })

  it('shows toll countries as a hint', async () => {
    stubApi([twoStopDay()], 'owner', [], {
      legs: [leg('s1', 's2', { toll_countries: ['PT'] })],
      issues: [],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Tolls: PT')).toBeInTheDocument()
  })

  it('draws an uncomputed leg as a dashed straight line and says the drive time is unknown', async () => {
    stubApi([twoStopDay()], 'owner', [], {
      legs: [leg('s1', 's2', { status: 'uncomputed', geometry: null, distance_m: null, duration_s: null })],
      issues: [],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Drive time unknown')).toBeInTheDocument()
    const map = MockMap.instances.at(-1)!
    await waitFor(() => {
      const f = map.sources.route.data.features[0]
      expect(f.properties.computed).toBe(false)
      expect(f.geometry.coordinates).toEqual([[-9.1, 38.7], [-9.4, 38.8]])
    })
  })

  it('lets editors retry uncomputed legs and then shows the drive time', async () => {
    const calls = stubApi([twoStopDay()], 'owner', [], {
      legs: [leg('s1', 's2', { status: 'uncomputed', geometry: null, distance_m: null, duration_s: null })],
      issues: [],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(calls.find((c) => c.url.endsWith('/legs/recompute'))).toMatchObject({ method: 'POST' })
    expect(await screen.findByText('45 min')).toBeInTheDocument()
    expect(screen.queryByText('Drive time unknown')).not.toBeInTheDocument()
  })

  it('does not offer retry to viewers', async () => {
    stubApi([twoStopDay()], 'viewer', [], {
      legs: [leg('s1', 's2', { status: 'uncomputed', geometry: null, distance_m: null, duration_s: null })],
      issues: [],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Drive time unknown')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('shows warnings for the selected day as chips with details', async () => {
    stubApi([twoStopDay()], 'owner', [], {
      legs: [],
      issues: [
        issue('drive_time_exceeded', 'Driving 9 h exceeds your limit of 8 h.'),
        issue('budget', 'Other day issue', { day_id: 'other' }),
      ],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const chip = await screen.findByRole('button', { name: /Driving 9 h exceeds/ })
    expect(screen.queryByText('Other day issue')).not.toBeInTheDocument()
    expect(chip).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(chip)
    expect(chip).toHaveAttribute('aria-expanded', 'true')
    const details = screen.getByRole('region', { name: 'Warning details' })
    expect(within(details).getByText(/Suggested fix/)).toBeInTheDocument()
  })

  it('marks errors differently from warnings', async () => {
    stubApi([twoStopDay()], 'owner', [], {
      legs: [],
      issues: [issue('unresolved_place', 'A stop has no location.', { severity: 'error' })],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByRole('button', { name: 'Error: A stop has no location.' })).toHaveAttribute(
      'data-severity',
      'error',
    )
  })

  it('names the severity in the accessible name and links the chip to its details', async () => {
    stubApi([twoStopDay()], 'owner', [], { legs: [], issues: [issue('budget', 'Over budget.')] })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const chip = await screen.findByRole('button', { name: 'Warning: Over budget.' })
    await userEvent.click(chip)
    const details = screen.getByRole('region', { name: 'Warning details' })
    expect(chip).toHaveAttribute('aria-controls', details.id)
  })

  it('updates warnings after an edit', async () => {
    const routing: Routing = {
      legs: [],
      issues: [issue('day_overfull', 'Day 1 is overfull.')],
    }
    stubApi([twoStopDay()], 'owner', [], routing)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByRole('button', { name: /Day 1 is overfull/ })).toBeInTheDocument()
    routing.issues = []
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Day 1 is overfull/ })).not.toBeInTheDocument(),
    )
  })

  it('shows trip warnings in the trip view', async () => {
    stubApi([twoStopDay()], 'owner', [], {
      legs: [],
      issues: [issue('no_overnight', 'No overnight stop.', { day_id: 'd1' })],
    })
    renderPage()
    expect(await screen.findByRole('button', { name: /No overnight stop/ })).toBeInTheDocument()
  })
})
