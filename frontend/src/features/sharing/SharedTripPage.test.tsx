import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { MockMap } from '../../test/maplibre-mock'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'
import { SharedTripPage } from './SharedTripPage'
import { rememberReturnTo, takeReturnTo } from './returnTo'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))
vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  document.head.querySelectorAll('meta[name="referrer"]').forEach((m) => m.remove())
})

const shared = {
  trip: { title: 'Portugal', start_date: '2027-05-03', end_date: '2027-05-04', travel_style: 'road_trip' },
  days: [
    {
      position: 0,
      title: 'Coast',
      stops: [
        { id: 's1', position: 0, kind: 'sight', planned_arrival: '09:30:00', planned_departure: null, duration_minutes: 60, place: { name: 'Lisbon', longitude: -9.14, latitude: 38.72 } },
        { id: 's2', position: 1, kind: 'sleep', planned_arrival: null, planned_departure: null, duration_minutes: null, place: { name: 'Faro', longitude: -7.93, latitude: 37.02 } },
      ],
    },
    { position: 1, title: null, stops: [] },
  ],
  legs: [
    { from_stop_id: 's1', to_stop_id: 's2', mode: 'car', distance_m: 278000, duration_s: 10200, geometry: [[-9.14, 38.72], [-8.5, 37.5], [-7.93, 37.02]] },
  ],
}

interface Stub {
  status?: number
  signedIn?: boolean
  copyStatus?: number
  templateStatus?: number
}

function stubApi(stub: Stub = {}, body: unknown = shared) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/shared/tok') {
      return Promise.resolve(
        stub.status
          ? Response.json({ code: 'x', message: 'nope' }, { status: stub.status })
          : Response.json(body),
      )
    }
    if (url === '/api/auth/me') {
      return Promise.resolve(
        stub.signedIn
          ? Response.json({ id: 'u1', email: 'a@b.c', display_name: null })
          : Response.json({ code: 'unauthorized', message: 'Not signed in' }, { status: 401 }),
      )
    }
    if (url === '/api/shared/tok/copy' && method === 'POST') {
      return Promise.resolve(
        stub.copyStatus
          ? Response.json({ code: 'x', message: 'Could not copy' }, { status: stub.copyStatus })
          : Response.json({ id: 'new-trip' }, { status: 201 }),
      )
    }
    if (url === '/api/shared/tok/templates' && method === 'POST') {
      return Promise.resolve(
        stub.templateStatus
          ? Response.json({ code: 'x', message: 'Could not save the template' }, { status: stub.templateStatus })
          : Response.json({ id: 'tpl-1', title: 'Portugal' }, { status: 201 }),
      )
    }
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function renderPage(props: { onCopied?: (id: string) => void; onNeedSignIn?: () => void } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SharedTripPage token="tok" onCopied={props.onCopied ?? vi.fn()} onNeedSignIn={props.onNeedSignIn ?? vi.fn()} />
    </QueryClientProvider>,
  )
  return client
}

describe('SharedTripPage', () => {
  it('fits the map to the destination bbox for a city trip without stops', async () => {
    MockMap.instances.length = 0
    stubApi(
      {},
      {
        ...shared,
        trip: { ...shared.trip, travel_style: 'city_trip', destination: { name: 'Hamburg', longitude: 10, latitude: 53.55, bbox: [9.7, 53.4, 10.3, 53.7] } },
        days: [{ position: 0, title: null, stops: [] }],
        legs: [],
      },
    )
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    // The map chunk is lazy: the instance only exists once vite has transformed it, which stalls under load.
    await waitFor(() => expect(MockMap.instances[0]?.fitBounds).toHaveBeenCalled(), { timeout: LAZY_CHUNK_TIMEOUT })
    expect(MockMap.instances[0].fitBounds.mock.calls.at(-1)![0]).toEqual([
      [9.7, 53.4],
      [10.3, 53.7],
    ])
  })

  it('frames a city-sized area for an oversized admin-area box of a city trip', async () => {
    MockMap.instances.length = 0
    stubApi(
      {},
      {
        ...shared,
        trip: {
          ...shared.trip,
          travel_style: 'city_trip',
          destination: { name: 'Hamburg', longitude: 10.0013, latitude: 53.5502, bbox: [8.10449905693531, 53.39511185654728, 10.325280278921127, 54.02765001948981] },
        },
        days: [{ position: 0, title: null, stops: [] }],
        legs: [],
      },
    )
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    await waitFor(() => expect(MockMap.instances[0]?.fitBounds).toHaveBeenCalled(), { timeout: LAZY_CHUNK_TIMEOUT })
    const [[w, s], [e, n]] = MockMap.instances[0].fitBounds.mock.calls.at(-1)![0]
    expect(w).toBeLessThan(10.0013)
    expect(e).toBeGreaterThan(10.0013)
    expect((n - s) * 111.32).toBeCloseTo(40, 0)
  })

  it('keeps the full destination box of a road trip', async () => {
    MockMap.instances.length = 0
    stubApi(
      {},
      {
        ...shared,
        trip: { ...shared.trip, travel_style: 'road_trip', destination: { name: 'Algarve', longitude: -8, latitude: 37.2, bbox: [-9, 36.9, -7.4, 37.6] } },
        days: [{ position: 0, title: null, stops: [] }],
        legs: [],
      },
    )
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    await waitFor(() => expect(MockMap.instances[0]?.fitBounds).toHaveBeenCalled(), { timeout: LAZY_CHUNK_TIMEOUT })
    expect(MockMap.instances[0].fitBounds.mock.calls.at(-1)![0]).toEqual([
      [-9, 36.9],
      [-7.4, 37.6],
    ])
  })

  it('centres on the point for a destination bbox crossing the antimeridian', async () => {
    MockMap.instances.length = 0
    stubApi(
      {},
      {
        ...shared,
        trip: { ...shared.trip, travel_style: 'city_trip', destination: { name: 'Suva', longitude: 178.4, latitude: -18.1, bbox: [177.2, -19, -179.8, -17] } },
        days: [{ position: 0, title: null, stops: [] }],
        legs: [],
      },
    )
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    // The map chunk is lazy: the instance only exists once vite has transformed it, which stalls under load.
    await waitFor(() => expect(MockMap.instances[0]?.fitBounds).toHaveBeenCalled(), { timeout: LAZY_CHUNK_TIMEOUT })
    const [[w], [e]] = MockMap.instances[0].fitBounds.mock.calls.at(-1)![0] as [[number, number], [number, number]]
    expect(w).toBeLessThan(e)
    expect(w).toBeLessThan(178.4)
    expect(e).toBeGreaterThan(178.4)
  })

  it('shows the destination name and centres the map on it for a trip without stops or bbox', async () => {
    MockMap.instances.length = 0
    stubApi(
      {},
      {
        ...shared,
        trip: { ...shared.trip, travel_style: 'city_trip', destination: { name: 'Hamburg', longitude: 10, latitude: 53.55 } },
        days: [{ position: 0, title: null, stops: [] }],
        legs: [],
      },
    )
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.getByText(/Hamburg/)).toBeInTheDocument()
    // The map chunk is lazy: the instance only exists once vite has transformed it, which stalls under load.
    await waitFor(() => expect(MockMap.instances[0]?.fitBounds).toHaveBeenCalled(), { timeout: LAZY_CHUNK_TIMEOUT })
    const [[w, s], [e, n]] = MockMap.instances[0].fitBounds.mock.calls.at(-1)![0] as [[number, number], [number, number]]
    expect(w).toBeLessThan(10)
    expect(e).toBeGreaterThan(10)
    expect(s).toBeLessThan(53.55)
    expect(n).toBeGreaterThan(53.55)
  })

  it('shows no destination and does not fit the map for a trip with neither stops nor destination', async () => {
    MockMap.instances.length = 0
    stubApi({}, { ...shared, trip: { ...shared.trip, destination: null }, days: [{ position: 0, title: null, stops: [] }], legs: [] })
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.queryByText(/Hamburg/)).not.toBeInTheDocument()
    // The map chunk is lazy: the instance only exists once vite has transformed it, which stalls under load.
    await waitFor(() => expect(MockMap.instances.length).toBeGreaterThan(0), { timeout: LAZY_CHUNK_TIMEOUT })
    expect(MockMap.instances[0].fitBounds).not.toHaveBeenCalled()
  })

  it('shows the City trip label', async () => {
    stubApi({}, { ...shared, trip: { ...shared.trip, travel_style: 'city_trip' } })
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.getByText(/City trip/)).toBeInTheDocument()
  })

  it('shows the itinerary read-only: title, days, stops, times and leg summary', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    const day = screen.getByRole('region', { name: 'Day 1: Coast' })
    expect(within(day).getByText('Lisbon')).toBeInTheDocument()
    expect(within(day).getByText('Faro')).toBeInTheDocument()
    expect(within(day).getByText(/09:30/)).toBeInTheDocument()
    expect(within(day).getByText(/278 km/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Day 2' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete|add|edit/i })).not.toBeInTheDocument()
  })

  it('draws markers and the route line on the map', async () => {
    MockMap.instances.length = 0
    stubApi()
    renderPage()
    expect(await screen.findByRole('img', { name: 'Lisbon' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Faro' })).toHaveAttribute('data-destination')
  })

  it('shows the lodging name on the day it is slept in', async () => {
    stubApi(
      {},
      {
        ...shared,
        days: [
          { ...shared.days[0], lodging: { name: 'Casa Azul', longitude: -7.9, latitude: 37.0 } },
          { position: 1, title: null, stops: [] },
        ],
      },
    )
    renderPage()
    const day = await screen.findByRole('region', { name: 'Day 1: Coast' })
    expect(within(day).getByText('Sleeps at Casa Azul')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Day 2' })).queryByText(/Sleeps at/)).not.toBeInTheDocument()
  })

  it('draws a lodging marker for each distinct lodging place', async () => {
    MockMap.instances.length = 0
    stubApi(
      {},
      {
        ...shared,
        days: [
          { ...shared.days[0], lodging: { name: 'Casa Azul', longitude: -7.9, latitude: 37.0 } },
          { position: 1, title: null, stops: [], lodging: { name: 'Casa Azul', longitude: -7.9, latitude: 37.0 } },
        ],
      },
    )
    renderPage()
    const marker = await screen.findByRole('img', { name: 'Casa Azul' })
    expect(marker).toHaveAttribute('data-lodging')
    expect(document.querySelectorAll('[data-lodging]')).toHaveLength(1)
  })

  it('shows no lodging line or marker when no day has a lodging', async () => {
    stubApi({}, { ...shared, days: shared.days.map((d) => ({ ...d, lodging: null })) })
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.queryByText(/Sleeps at/)).not.toBeInTheDocument()
    expect(document.querySelector('[data-lodging]')).toBeNull()
  })

  it('sets Referrer-Policy no-referrer while shown and removes it after', async () => {
    stubApi()
    const client = new QueryClient()
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <SharedTripPage token="tok" onCopied={vi.fn()} onNeedSignIn={vi.fn()} />
      </QueryClientProvider>,
    )
    expect(document.head.querySelector('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer')
    unmount()
    expect(document.head.querySelector('meta[name="referrer"]')).toBeNull()
  })

  it('writes nothing to the local database', async () => {
    stubApi()
    const spy = vi.spyOn(db, 'clearAll')
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(spy).not.toHaveBeenCalled()
    expect(await db.trips.count()).toBe(0)
  })

  it.each([
    [404, /no longer available/i],
    [429, /too many requests/i],
    [500, /could not load/i],
  ])('shows a friendly message for status %i', async (status, text) => {
    stubApi({ status })
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
  })

  it('keeps the trip and an open copy dialog with its typed date when a refetch fails on the network', async () => {
    const stub: Stub = { signedIn: true }
    stubApi(stub)
    const user = userEvent.setup()
    const client = renderPage()
    await user.click(await screen.findByRole('button', { name: 'Copy to my trips' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('Start date'), '2027-08-01')
    stub.status = 503
    await client.refetchQueries({ queryKey: ['shared', 'tok'] })
    await waitFor(() => expect(client.getQueryState(['shared', 'tok'])?.status).toBe('error'))
    expect(screen.getByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getByLabelText('Start date')).toHaveValue('2027-08-01')
    expect(screen.queryByText(/Could not load this trip/)).not.toBeInTheDocument()
  })

  it('replaces the trip with the gone text when a refetch answers 404', async () => {
    const stub: Stub = {}
    stubApi(stub)
    const client = renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    stub.status = 404
    await client.refetchQueries({ queryKey: ['shared', 'tok'] })
    expect(await screen.findByRole('alert')).toHaveTextContent('This link is no longer available.')
    expect(screen.queryByRole('heading', { name: 'Portugal' })).not.toBeInTheDocument()
  })

  it('offers Retry on a failed first load and loads the page with it', async () => {
    const stub: Stub = { status: 503 }
    stubApi(stub)
    const user = userEvent.setup()
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load this trip')
    stub.status = undefined
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
  })

  it('asks a signed-in visitor for a start date and copies the trip', async () => {
    const fn = stubApi({ signedIn: true })
    const onCopied = vi.fn()
    const user = userEvent.setup()
    renderPage({ onCopied })
    await user.click(await screen.findByRole('button', { name: 'Copy to my trips' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('Start date'), '2027-08-01')
    await user.click(within(dialog).getByRole('button', { name: 'Copy trip' }))
    await waitFor(() => expect(onCopied).toHaveBeenCalledWith('new-trip'))
    const post = fn.mock.calls.find(([u]) => u === '/api/shared/tok/copy')!
    expect(JSON.parse((post[1] as RequestInit).body as string)).toEqual({ start_date: '2027-08-01' })
  })

  it('requires a start date before copying', async () => {
    const fn = stubApi({ signedIn: true })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Copy to my trips' }))
    await user.click(await screen.findByRole('button', { name: 'Copy trip' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/start date/i)
    expect(fn.mock.calls.some(([u]) => u === '/api/shared/tok/copy')).toBe(false)
  })

  it('shows the error when copying fails', async () => {
    stubApi({ signedIn: true, copyStatus: 404 })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Copy to my trips' }))
    await user.type(await screen.findByLabelText('Start date'), '2027-08-01')
    await user.click(screen.getByRole('button', { name: 'Copy trip' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not copy')
  })

  it('sends a signed-out visitor to sign-in and remembers the shared page', async () => {
    stubApi({ signedIn: false })
    const onNeedSignIn = vi.fn()
    const user = userEvent.setup()
    renderPage({ onNeedSignIn })
    await user.click(await screen.findByRole('button', { name: 'Copy to my trips' }))
    await waitFor(() => expect(onNeedSignIn).toHaveBeenCalled())
    expect(takeReturnTo()).toEqual({ path: '/shared/tok', search: {} })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('SharedTripPage save as template', () => {
  it('saves the shared plan as a template for a signed-in visitor and confirms', async () => {
    const fn = stubApi({ signedIn: true })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Save as template' }))
    const dialog = await screen.findByRole('dialog', { name: 'Save as template' })
    expect(within(dialog).getByText('Copies the plan without notes.')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Template name')).toHaveValue('Portugal')
    await user.click(within(dialog).getByRole('button', { name: 'Save template' }))
    expect(await within(dialog).findByText('Template saved.')).toBeInTheDocument()
    const post = fn.mock.calls.find(([u]) => u === '/api/shared/tok/templates')!
    expect(JSON.parse((post[1] as RequestInit).body as string)).toEqual({ title: 'Portugal', description: null })
  })

  it('shows the error when saving fails', async () => {
    stubApi({ signedIn: true, templateStatus: 404 })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Save as template' }))
    await user.click(await screen.findByRole('button', { name: 'Save template' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the template')
  })

  it('disables saving and says so while offline', async () => {
    stubApi({ signedIn: true })
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Save as template' }))
    expect(await screen.findByRole('button', { name: 'Save template' })).toBeDisabled()
    expect(screen.getByText(/offline|connection/i)).toBeInTheDocument()
  })

  it('sends a signed-out visitor to sign-in without opening the sheet', async () => {
    const fn = stubApi({ signedIn: false })
    const onNeedSignIn = vi.fn()
    const user = userEvent.setup()
    renderPage({ onNeedSignIn })
    await user.click(await screen.findByRole('button', { name: 'Save as template' }))
    await waitFor(() => expect(onNeedSignIn).toHaveBeenCalled())
    expect(takeReturnTo()).toEqual({ path: '/shared/tok', search: {} })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(fn.mock.calls.some(([u]) => u === '/api/shared/tok/templates')).toBe(false)
  })
})

function setRaw(path: string) {
  localStorage.setItem('rumbo.returnTo', JSON.stringify({ path, at: Date.now() }))
}

describe('returnTo', () => {
  it('returns a remembered shared path once', () => {
    rememberReturnTo('/shared/abc_DEF-1')
    expect(takeReturnTo()).toEqual({ path: '/shared/abc_DEF-1', search: {} })
    expect(takeReturnTo()).toBeNull()
  })

  it('ignores anything that is not a shared page path', () => {
    setRaw('https://evil.example/shared/x')
    expect(takeReturnTo()).toBeNull()
    setRaw('//evil.example')
    expect(takeReturnTo()).toBeNull()
  })
})

describe('SharedTripPage origin', () => {
  const home = { name: 'Hamburg', longitude: 10, latitude: 53.5 }
  const originLegs = [
    { origin_end: 'start', stop_id: 's1', mode: 'car', distance_m: 1000, duration_s: 60, geometry: [[10, 53.5], [-9.14, 38.72]] },
    { origin_end: 'end', stop_id: 's2', mode: null, distance_m: null, duration_s: null, geometry: null },
  ]

  it('shows the home pin, a Start row on the first day, a Back row on the last day and the origin lines', async () => {
    MockMap.instances.length = 0
    stubApi({}, { ...shared, trip: { ...shared.trip, origin: home }, origin_legs: originLegs })
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    const first = screen.getByRole('region', { name: 'Day 1: Coast' })
    const last = screen.getByRole('region', { name: 'Day 2' })
    expect(within(first).getByText('Start: Hamburg')).toBeInTheDocument()
    expect(within(first).queryByText('Back to Hamburg')).not.toBeInTheDocument()
    expect(within(last).getByText('Back to Hamburg')).toBeInTheDocument()
    await waitFor(() => expect(document.querySelector('[data-home]')).not.toBeNull())
    // The map chunk is lazy: wait for the instance before reading its sources.
    await waitFor(() => expect(MockMap.instances[0]).toBeDefined(), { timeout: LAZY_CHUNK_TIMEOUT })
    MockMap.instances[0].emit('style.load')
    const lines = JSON.stringify(MockMap.instances[0].sources)
    expect(lines).toContain('"computed":true')
    expect(lines).toContain('"computed":false')
  })

  it('looks unchanged without an origin', async () => {
    stubApi({}, { ...shared, trip: { ...shared.trip, origin: null }, origin_legs: [] })
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.queryByText(/Start: /)).not.toBeInTheDocument()
    expect(screen.queryByText(/Back to /)).not.toBeInTheDocument()
    expect(document.querySelector('[data-home]')).toBeNull()
  })

  it('frames the origin for a trip with an origin but no stops and no destination', async () => {
    MockMap.instances.length = 0
    stubApi({}, { ...shared, trip: { ...shared.trip, origin: home }, days: [{ position: 0, title: null, stops: [] }], legs: [], origin_legs: [] })
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    // The map chunk is lazy: the instance only exists once vite has transformed it, which stalls under load.
    await waitFor(() => expect(MockMap.instances[0]?.fitBounds).toHaveBeenCalled(), { timeout: LAZY_CHUNK_TIMEOUT })
    const [[w, s], [e, n]] = MockMap.instances[0].fitBounds.mock.calls.at(-1)![0] as [[number, number], [number, number]]
    expect(w).toBeLessThan(10)
    expect(e).toBeGreaterThan(10)
    expect(s).toBeLessThan(53.5)
    expect(n).toBeGreaterThan(53.5)
  })

  describe('stay groups', () => {
    const stop = (id: string, name: string) => ({
      id,
      position: 0,
      kind: 'sight',
      planned_arrival: null,
      planned_departure: null,
      duration_minutes: null,
      place: { name, longitude: 1, latitude: 2 },
    })
    const grouped = {
      trip: { title: 'Iberia', start_date: '2027-05-03', end_date: '2027-05-07', travel_style: 'city_trip' },
      stays: [
        { position: 0, nights: 2, place: { name: 'Lisbon', longitude: -9.1, latitude: 38.7 } },
        { position: 1, nights: 3, place: { name: 'Porto', longitude: -8.6, latitude: 41.1 } },
      ],
      days: [
        { position: 0, date: '2027-05-03', stay_position: 0, title: null, stops: [stop('a', 'Alfama')] },
        { position: 1, date: '2027-05-04', stay_position: 0, title: null, stops: [] },
        { position: 2, date: '2027-05-05', stay_position: 1, title: null, stops: [] },
        { position: 3, date: '2027-05-06', stay_position: 1, title: null, stops: [] },
        { position: 4, date: '2027-05-07', stay_position: 1, title: null, stops: [stop('b', 'Ribeira')] },
      ],
      legs: [],
    }

    it('groups days under stay headers with nights and the date range', async () => {
      stubApi({}, grouped)
      renderPage()
      const lisbon = await screen.findByRole('group', { name: 'Lisbon' })
      expect(within(lisbon).getByText(/2 nights/)).toBeInTheDocument()
      expect(within(lisbon).getByText(/May 3 – May 4, 2027/)).toBeInTheDocument()
      expect(within(lisbon).getByRole('region', { name: 'Day 1' })).toBeInTheDocument()
      const porto = screen.getByRole('group', { name: 'Porto' })
      expect(within(porto).getByText(/3 nights/)).toBeInTheDocument()
      expect(within(porto).getByRole('region', { name: 'Day 5' })).toBeInTheDocument()
    })

    it('shows each day with its date', async () => {
      stubApi({}, grouped)
      renderPage()
      const day = await screen.findByRole('region', { name: 'Day 1' })
      expect(within(day).getByText('May 3, 2027')).toBeInTheDocument()
    })

    it('collapses consecutive empty days into one row that expands', async () => {
      stubApi({}, grouped)
      renderPage()
      const porto = await screen.findByRole('group', { name: 'Porto' })
      expect(within(porto).queryByRole('region', { name: 'Day 3' })).not.toBeInTheDocument()
      const toggle = within(porto).getByRole('button', { name: /^2 free days$/ })
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await userEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(within(porto).getByRole('region', { name: 'Day 3' })).toBeInTheDocument()
      expect(within(porto).getByRole('region', { name: 'Day 4' })).toBeInTheDocument()
    })

    it('keeps a single empty day as a normal day', async () => {
      stubApi({}, grouped)
      renderPage()
      const lisbon = await screen.findByRole('group', { name: 'Lisbon' })
      expect(within(lisbon).getByRole('region', { name: 'Day 2' })).toBeInTheDocument()
      expect(within(lisbon).queryByRole('button', { name: /free day/ })).not.toBeInTheDocument()
    })

    it('renders old payloads without stays as a flat list', async () => {
      stubApi()
      renderPage()
      expect(await screen.findByRole('region', { name: 'Day 1: Coast' })).toBeInTheDocument()
      expect(screen.queryByRole('group')).not.toBeInTheDocument()
    })
  })
})
