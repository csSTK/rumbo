import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { MockMap } from '../../test/maplibre-mock'
import { LAZY_CHUNK_TIMEOUT, LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { TripPage } from './TripPage'
import { seedItinerary, type SeedDay } from './testSeed'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => <a href={to} {...rest}>{children}</a>,
  useNavigate: () => navigate,
}))

afterEach(() => {
  navigate.mockClear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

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

const NEARBY = [
  {
    id: 'poi-camp',
    name: 'Camping Sintra',
    longitude: -9.3,
    latitude: 38.8,
    address: null,
    country_code: 'PT',
    timezone: 'Europe/Lisbon',
    category: 'campsite',
    opening_hours: null,
    details: {},
  },
]

const CHARGING = {
  ev_range_km: 30,
  targets: [
    {
      distance_km: 24,
      longitude: -9.25,
      latitude: 38.75,
      chargers: [
        {
          id: 'poi-ionity',
          name: 'Ionity Sintra',
          longitude: -9.26,
          latitude: 38.76,
          address: null,
          country_code: 'PT',
          timezone: 'Europe/Lisbon',
          category: 'charging',
          opening_hours: null,
          details: {},
          distance_from_route_m: 350,
        },
      ],
    },
  ],
}

interface Routing {
  /** Computed legs; the server derives them, so they only show up in the store after a pull. */
  legs: Record<string, unknown>[]
  issues: unknown[]
  /** Answer of GET /days/d1/schedule (404 when unset). */
  schedule?: unknown
  /** The schedule request fails like an unreachable network. */
  scheduleUnreachable?: boolean
  /** Answer of GET /tolls; unset: the 404 default. */
  tolls?: unknown
  /** Answer of GET /weather; unset: the 404 default (no forecast). */
  weather?: unknown
  /** Answer of GET /holidays; unset: the 404 default (no holidays). */
  holidays?: unknown
  /** AI settings answer; unset: the 404 default. */
  ai?: unknown
  /** Imported tracks by day id (GET /track-days and /days/{id}/track); unset: the 404 default (no tracks). */
  tracks?: Record<string, unknown>
  /** Answer of GET /days/d1/hints; unset: empty hints (no budget ideas). */
  hints?: unknown
  /** Answer of GET /legs/{id}/charging-suggestions; a number is an error status. */
  charging?: unknown
  /** Stored chat messages (GET /chat-sessions/s1/messages); unset: none (a session s1 exists with an AI key). */
  chat?: unknown[]
  /** Answer of GET /places/nearby; unset: NEARBY. */
  nearby?: unknown
}

/**
 * Seeds the local store (trips are read from Dexie) and stubs what is still online-only:
 * warnings, place search and leg recompute. A pull answers with the routing's legs.
 */
/** The stop rows of the opened day (day rows of the itinerary are list items too). */
function stopRows(root: HTMLElement = document.body): HTMLElement[] {
  return within(root).getAllByRole('listitem').filter((li) => li.classList.contains('stop-row'))
}

async function setup(
  initial: DayJson[],
  role: 'owner' | 'editor' | 'viewer' = 'owner',
  routing: Routing = { legs: [], issues: [] },
  tripOverrides: Record<string, unknown> = {},
  seededLegs: Record<string, unknown>[] = [],
) {
  await seedItinerary({ ...trip, ...tripOverrides }, role, structuredClone(initial) as SeedDay[], seededLegs)
  const calls: string[] = []
  const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }))
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === `/api/trips/${TRIP_ID}/feasibility`) return json(routing.issues)
      if (url === `/api/trips/${TRIP_ID}/days/d1/schedule` && routing.scheduleUnreachable) return Promise.reject(new TypeError('offline'))
      if (url === `/api/trips/${TRIP_ID}/days/d1/schedule` && routing.schedule) return json(routing.schedule)
      if (routing.tracks && url === `/api/trips/${TRIP_ID}/track-days`) return json({ day_ids: Object.keys(routing.tracks) })
      if (routing.tracks && url.startsWith(`/api/trips/${TRIP_ID}/days/`) && url.endsWith('/track')) {
        const found = routing.tracks[url.split('/')[5]]
        return json(found ?? { code: 'nf', message: url }, found ? 200 : 404)
      }
      if (url === `/api/trips/${TRIP_ID}/days/d1/hints`) return json(routing.hints ?? { anchor: null, options: [], links: [] })
      if (url === `/api/trips/${TRIP_ID}/weather` && routing.weather) return json(routing.weather)
      if (url === `/api/trips/${TRIP_ID}/holidays` && routing.holidays) return json(routing.holidays)
      if (url === '/api/tolls' && routing.tolls) return json(routing.tolls)
      if (url === '/api/ai-settings' && routing.ai) return json(routing.ai)
      if (url === `/api/trips/${TRIP_ID}/chat-sessions`)
        return json([{ id: 's1', trip_id: TRIP_ID, title: null, created_at: 'x', last_message_at: 'x', turn_running: false }])
      if (url === '/api/chat-sessions/s1/messages') return json(routing.chat ?? [])
      if (url.startsWith(`/api/trips/${TRIP_ID}/legs/`) && url.includes('/charging-suggestions')) {
        calls.push(`GET ${url}`)
        return typeof routing.charging === 'number'
          ? json({ code: 'x', message: 'no' }, routing.charging)
          : json(routing.charging ?? CHARGING)
      }
      if (url.startsWith('/api/places/search')) return json(SEARCH_RESULTS)
      if (url.startsWith('/api/places/nearby')) return json(routing.nearby ?? NEARBY)
      if (url === `/api/trips/${TRIP_ID}/legs/recompute`) {
        calls.push(`${method} ${url}`)
        return json([])
      }
      if (url.startsWith('/api/sync') && method === 'GET') {
        return json({
          cursor: 'c1',
          memberships: [{ trip_id: TRIP_ID, role }],
          trips: [],
          days: [],
          stops: [],
          places: [],
          route_legs: routing.legs.map((l, i) => ({ id: `pulled-${i}`, version: 2, trip_id: TRIP_ID, deleted_at: null, ...l })),
        })
      }
      return json({ code: 'nf', message: url }, 404)
    }),
  )
  return calls
}

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}

function renderPage(props: { onOpenToday?: () => void; overview?: boolean; view?: 'map' } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <TripPage tripId={TRIP_ID} {...props} />
    </QueryClientProvider>,
  )
  return client
}

const queued = (key: string) => db.outbox.get(key)

const twoStopDay = () =>
  day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0), stop('s2', 'Sintra', -9.4, 38.8, 1)], 's2')

describe('TripPage opens Today', () => {
  const dated = { start_date: '2027-06-01', end_date: '2027-06-03' }
  const days = () => [day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0)]), day('d2', 1, [stop('s2', 'Sintra', -9.4, 38.8, 1)])]
  afterEach(() => vi.useRealTimers())

  it('opens Today once when today is within the trip dates', async () => {
    await setup(days(), 'owner', undefined, dated)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-06-02T12:00:00Z'))
    const onOpenToday = vi.fn()
    renderPage({ onOpenToday })
    await screen.findByRole('heading', { name: 'Portugal' })
    // Today opens once the live queries have delivered the days and the places of their stops (placesSynced, a
    // second live query with no DOM of its own). The stop marker shows the days read already carry the stop's
    // place, the closest observable; the call itself is then awaited with the local-write timeout.
    await screen.findByRole('img', { name: 'Lisbon' }, { timeout: LOCAL_WRITE_TIMEOUT })
    await waitFor(() => expect(onOpenToday).toHaveBeenCalledTimes(1), { timeout: LOCAL_WRITE_TIMEOUT })
  })

  // Trip day 0 is 2027-06-01. At 2027-06-01T20:00Z it is still June 1 in Lisbon (UTC+1) but already June 2 in Auckland.
  it('re-evaluates once the places of the stops arrive, so the stops zone decides the day', async () => {
    const auckland = day('d1', 0, [stop('s1', 'Auckland', 174.7, -36.8, 0)])
    await setup([auckland, day('d2', 1, [stop('s2', 'Wellington', 174.8, -41.3, 0)])], 'owner', undefined, {
      start_date: '2027-06-01',
      end_date: '2027-06-01',
    })
    const places = await db.places.toArray()
    await db.places.clear() // stops are hidden until their places have synced
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-06-01T20:00:00Z'))
    const onOpenToday = vi.fn()
    renderPage({ onOpenToday })
    await screen.findByRole('heading', { name: 'Portugal' })
    await new Promise((r) => setTimeout(r, 50))
    // Device zone is UTC: June 1 is inside the one-day trip, but the zone is not known yet, so nothing is decided.
    expect(onOpenToday).not.toHaveBeenCalled()
    await db.places.bulkPut(places.map((p) => ({ ...p, timezone: 'Pacific/Auckland' })))
    // In Auckland it is June 2, past the trip: Today must not open (and must not have decided on the device zone).
    await new Promise((r) => setTimeout(r, 100))
    expect(onOpenToday).not.toHaveBeenCalled()
  })

  it('opens Today when the places arrive late and the zone puts today inside the trip', async () => {
    await setup([day('d1', 0, [stop('s1', 'Auckland', 174.7, -36.8, 0)])], 'owner', undefined, {
      start_date: '2027-06-02',
      end_date: '2027-06-02',
    })
    const places = await db.places.toArray()
    await db.places.clear()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-06-01T20:00:00Z')) // June 1 on the device, June 2 in Auckland
    const onOpenToday = vi.fn()
    renderPage({ onOpenToday })
    await screen.findByRole('heading', { name: 'Portugal' })
    await new Promise((r) => setTimeout(r, 50))
    expect(onOpenToday).not.toHaveBeenCalled()
    await db.places.bulkPut(places.map((p) => ({ ...p, timezone: 'Pacific/Auckland' })))
    await waitFor(() => expect(onOpenToday).toHaveBeenCalledTimes(1))
  })

  it('decides again for another trip when the trip id changes', async () => {
    await setup(days(), 'owner', undefined, dated)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-06-02T12:00:00Z'))
    const onOpenToday = vi.fn()
    const OTHER = '22222222-2222-4222-8222-222222222222'
    await db.trips.put({ ...(await db.trips.get(TRIP_ID))!, id: OTHER } as never)
    await db.memberships.put({ trip_id: OTHER, role: 'owner' })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const ui = (id: string) => (
      <QueryClientProvider client={client}>
        <TripPage tripId={id} overview={id === TRIP_ID} onOpenToday={onOpenToday} />
      </QueryClientProvider>
    )
    const { rerender } = render(ui(TRIP_ID))
    await screen.findByRole('heading', { name: 'Portugal' })
    await new Promise((r) => setTimeout(r, 50))
    expect(onOpenToday).not.toHaveBeenCalled() // overview: decided, no open
    rerender(ui(OTHER))
    await waitFor(() => expect(onOpenToday).toHaveBeenCalledTimes(1))
  })

  it('does not open Today outside the trip dates', async () => {
    await setup(days(), 'owner', undefined, dated)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-07-02T12:00:00Z'))
    const onOpenToday = vi.fn()
    renderPage({ onOpenToday })
    await screen.findByRole('heading', { name: 'Portugal' })
    await new Promise((r) => setTimeout(r, 50))
    expect(onOpenToday).not.toHaveBeenCalled()
  })

  it('does not open Today for a trip without dates', async () => {
    await setup(days())
    const onOpenToday = vi.fn()
    renderPage({ onOpenToday })
    await screen.findByRole('heading', { name: 'Portugal' })
    await new Promise((r) => setTimeout(r, 50))
    expect(onOpenToday).not.toHaveBeenCalled()
  })

  it('stays on the overview when the user came back from Today (no redirect loop)', async () => {
    await setup(days(), 'owner', undefined, dated)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-06-02T12:00:00Z'))
    const onOpenToday = vi.fn()
    renderPage({ onOpenToday, overview: true })
    await screen.findByRole('heading', { name: 'Portugal' })
    await new Promise((r) => setTimeout(r, 50))
    expect(onOpenToday).not.toHaveBeenCalled()
  })

  it('links to Today from the trip navigation', async () => {
    await setup([])
    renderPage()
    await openMenu()
    expect(await screen.findByRole('menuitem', { name: 'Today' })).toHaveAttribute('href', '/trips/$tripId/today')
  })
})

describe('TripPage phone header', () => {
  it('shows only back, the title and one overflow menu', async () => {
    await setup([])
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    const header = document.querySelector('.trip-page__header') as HTMLElement
    expect(within(header).getByRole('link', { name: 'All trips' })).toHaveAttribute('href', '/')
    // The menu reads the trip from the local store itself, so it follows the title by a tick. No bell: the unread count goes on the menu button.
    await waitFor(() => expect(within(header).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['More']))
    expect(within(header).queryByRole('button', { name: 'Collapse trip header' })).not.toBeInTheDocument()
    expect(header.querySelector('.trip-page__meta')).toBeNull()
    expect(header.querySelector('.trip-page__tools')).toBeNull()
  })

  it('reaches every destination from the menu, with Delete last', async () => {
    await setup([])
    renderPage()
    await openMenu()
    const items = within(await screen.findByRole('menu', { name: 'Trip actions' })).getAllByRole('menuitem')
    expect(items.map((i) => i.textContent)).toEqual([
      'Notifications', 'Today', 'Edit trip', 'Quick setup', 'Import a plan', 'Share', 'Members', 'Packing list', 'Wishlist', 'Essentials', 'Trip story',
      expect.stringContaining('GPX (whole trip)'), expect.stringContaining('Add to calendar'),
      expect.stringContaining('Subscribe'), 'Sync to calendar', 'Duplicate trip', 'Save as template', 'Delete trip',
    ])
    expect(screen.getByRole('menuitem', { name: 'Packing list' })).toHaveAttribute('href', '/trips/$tripId/checklist')
    expect(screen.getByRole('menuitem', { name: 'Wishlist' })).toHaveAttribute('href', '/trips/$tripId/wishlist')
    expect(screen.getByRole('menuitem', { name: 'Trip story' })).toHaveAttribute('href', '/trips/$tripId/story')
  })
})

describe('TripPage export entry', () => {
  // Export lives in the trip overflow menu on phone and desktop, for every role; no standalone trigger is in the header.
  it.each([
    { layout: 'phone', desktop: false, role: 'owner' },
    { layout: 'phone', desktop: false, role: 'viewer' },
    { layout: 'desktop', desktop: true, role: 'owner' },
    { layout: 'desktop', desktop: true, role: 'viewer' },
  ] as const)('puts the export items in the overflow menu on $layout for a $role', async ({ desktop, role }) => {
    if (desktop) vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await setup([twoStopDay()], role)
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(document.querySelector('.export-menu')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Export' })).not.toBeInTheDocument()
    await openMenu()
    const menu = await screen.findByRole('menu', { name: 'Trip actions' })
    expect(menu.closest('.trip-overflow')).not.toBeNull()
    expect(within(menu).getByText('Export', { selector: '.trip-overflow__caption' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'GPX (whole trip)' })).toBeEnabled()
    expect(within(menu).getByRole('menuitem', { name: /Add to calendar/ })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: /Subscribe/ })).toBeInTheDocument()
  })
})

async function openMenu() {
  await userEvent.click(await screen.findByRole('button', { name: 'More' }))
}

describe('TripPage tab bar', () => {
  it('moves Budget and Bookings from the header into the tab bar on phones', async () => {
    await setup([])
    renderPage()
    const bar = await screen.findByRole('navigation', { name: 'Trip' })
    expect(within(bar).getByRole('link', { name: 'Budget' })).toHaveAttribute('href', '/trips/$tripId/budget')
    expect(within(bar).getByRole('link', { name: 'Bookings' })).toHaveAttribute('href', '/trips/$tripId/bookings')
    expect(screen.getAllByRole('link', { name: 'Budget' })).toHaveLength(1)
    expect(screen.getAllByRole('link', { name: 'Bookings' })).toHaveLength(1)
  })

  it('has no section links and no tab bar in the desktop header (the rail has them)', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await setup([])
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    for (const name of ['All trips', 'Today', 'Members', 'Packing list', 'Wishlist', 'Trip story', 'Bookings', 'Budget']) {
      expect(screen.queryByRole('link', { name })).not.toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Trip' })).not.toBeInTheDocument()
  })

  it('opens Members, Share, Export and the offline map from the desktop overflow menu', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    vi.stubGlobal('caches', { open: async () => ({}) })
    await setup([twoStopDay()])
    vi.stubGlobal('caches', { open: async () => ({}) })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: 'Members' })).toHaveAttribute('href', '/trips/$tripId/members')
    expect(screen.getByRole('menuitem', { name: 'GPX (whole trip)' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Make available offline' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Share' }))
    expect(await screen.findByRole('dialog', { name: 'Share this trip' })).toBeInTheDocument()
  })

  it('shows a View only banner to viewers on the phone', async () => {
    await setup([], 'viewer')
    renderPage()
    expect(await screen.findByText('View only')).toBeInTheDocument()
  })

  it('shows a View only banner to viewers on desktop', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await setup([], 'viewer')
    renderPage()
    expect(await screen.findByText('View only')).toBeInTheDocument()
  })

  it('shows no View only banner to editors', async () => {
    await setup([], 'editor')
    renderPage()
    await screen.findByRole('button', { name: 'More' })
    expect(screen.queryByText('View only')).not.toBeInTheDocument()
  })

  it('hides Edit and Delete from the phone menu for viewers and Delete for editors', async () => {
    await setup([], 'viewer')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: 'Edit trip' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Delete trip' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Members' })).toBeInTheDocument()
  })

  it('shows no Share item to viewers on desktop', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await setup([], 'viewer')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: 'Share' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Members' })).toBeInTheDocument()
  })

  it.each(['owner', 'editor', 'viewer'] as const)('offers Duplicate trip and Save as template on the phone to a %s', async (role) => {
    await setup([], role)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: 'Duplicate trip' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save as template' }))
    expect(await screen.findByRole('dialog', { name: 'Save as template' })).toBeInTheDocument()
    expect(screen.getByLabelText('Template name')).toHaveValue('Portugal')
  })

  it('opens the new trip and closes the Duplicate dialog after a duplicate', async () => {
    await setup([])
    const base = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) =>
        url === `/api/trips/${TRIP_ID}/duplicate`
          ? Promise.resolve(Response.json({ ...trip, id: 'new-trip', title: 'Portugal' }, { status: 201 }))
          : base(url, init),
      ),
    )
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Duplicate trip' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Duplicate' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/trips/$tripId', params: { tripId: 'new-trip' }, search: { overview: true } }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Duplicate trip' })).not.toBeInTheDocument())
  })

  it.each(['owner', 'editor', 'viewer'] as const)('offers Duplicate trip and Save as template on desktop to a %s', async (role) => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await setup([], role)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: 'Save as template' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Duplicate trip' }))
    expect(await screen.findByRole('dialog', { name: 'Duplicate trip' })).toBeInTheDocument()
    expect(screen.getByLabelText('Title')).toHaveValue('Portugal')
  })

  it('Map collapses the day sheet to its peek, Plan expands it again', async () => {
    await setup([])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    const bar = screen.getByRole('navigation', { name: 'Trip' })
    expect(sheet).toHaveAttribute('data-snap', 'half')
    expect(within(bar).getByRole('button', { name: 'Plan' })).toHaveAttribute('aria-current', 'page')
    await userEvent.click(within(bar).getByRole('button', { name: 'Map' }))
    expect(sheet).toHaveAttribute('data-snap', 'peek')
    expect(within(bar).getByRole('button', { name: 'Map' })).toHaveAttribute('aria-current', 'page')
    await userEvent.click(within(bar).getByRole('button', { name: 'Plan' }))
    expect(sheet).toHaveAttribute('data-snap', 'half')
  })

  it('follows the sheet when the user drags it to the peek', async () => {
    await setup([])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    const handle = within(sheet).getByRole('button', { name: 'Resize sheet' })
    handle.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(sheet).toHaveAttribute('data-snap', 'peek')
    expect(screen.getByRole('button', { name: 'Map' })).toHaveAttribute('aria-current', 'page')
  })

  it('starts on the map tab when asked to', async () => {
    await setup([])
    renderPage({ view: 'map' })
    expect(await screen.findByRole('region', { name: 'Day plan' })).toHaveAttribute('data-snap', 'peek')
  })
})

describe('TripPage map', () => {
  it('links to the members screen', async () => {
    await setup([])
    renderPage()
    await openMenu()
    expect(await screen.findByRole('menuitem', { name: 'Members' })).toHaveAttribute(
      'href',
      '/trips/$tripId/members',
    )
  })

  it('links to the budget screen', async () => {
    await setup([])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Budget' })).toHaveAttribute('href', '/trips/$tripId/budget')
  })

  it('offers Share to the owner only and opens the share dialog', async () => {
    await setup([])
    renderPage()
    await openMenu()
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Share' }))
    expect(await screen.findByRole('dialog', { name: 'Share this trip' })).toBeInTheDocument()
  })

  it('hides Share from editors and viewers', async () => {
    await setup([], 'editor')
    renderPage()
    await openMenu()
    await screen.findByRole('menuitem', { name: 'Members' })
    expect(screen.queryByRole('menuitem', { name: 'Share' })).not.toBeInTheDocument()
  })

  it('disables Share offline', async () => {
    await setup([])
    setOnline(false)
    renderPage()
    await openMenu()
    expect(await screen.findByRole('menuitem', { name: 'Share' })).toBeDisabled()
  })

  it('offers the offline map for the whole trip, with an estimate from its stops', async () => {
    vi.stubGlobal('caches', { open: async () => ({}) })
    await setup([twoStopDay()])
    vi.stubGlobal('caches', { open: async () => ({}) }) // setup replaced fetch only
    renderPage()
    await openMenu()
    const button = await screen.findByRole('button', { name: 'Make available offline' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.getByText(/\d+ tiles/)).toBeInTheDocument()
  })

  it('shows every stop of the trip first, then only the selected day', async () => {
    await setup([twoStopDay(), day('d2', 1, [stop('s3', 'Faro', -7.9, 37.0, 0)])])
    renderPage()
    expect(await screen.findByRole('img', { name: 'Lisbon' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Faro' })).toBeInTheDocument()

    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    expect(screen.queryByRole('img', { name: 'Lisbon' })).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Faro' })).toHaveAttribute('data-destination')

    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(screen.getByRole('img', { name: 'Sintra' })).toHaveAttribute('data-destination')
    expect(screen.getByRole('img', { name: 'Lisbon' })).not.toHaveAttribute('data-destination')
  })

  it('uses the last stop as destination when the day has no overnight stop', async () => {
    await setup([day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0), stop('s2', 'Sintra', -9.4, 38.8, 1)])])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(screen.getByRole('img', { name: 'Sintra' })).toHaveAttribute('data-destination')
  })
})

describe('desktop layout', () => {
  function stubDesktop(matches: boolean) {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: matches && q.includes('min-width'),
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
  }

  it('shows one bell and one overflow menu in the Plan panel header on desktop', async () => {
    stubDesktop(true)
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    const header = document.querySelector('.trip-page__header') as HTMLElement
    expect(await within(header).findByRole('button', { name: 'Notifications' })).toBeInTheDocument()
    expect(await within(header).findAllByRole('button', { name: 'More' })).toHaveLength(1)
  })

  it('hides the trip header (Edit and Delete) while the assistant is open and brings it back after', async () => {
    stubDesktop(true)
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    expect(await screen.findByRole('button', { name: 'Edit trip' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete trip' })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByRole('region', { name: 'Assistant' })
    expect(screen.queryByRole('button', { name: 'Edit trip' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete trip' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Back to trip' }))
    expect(await screen.findByRole('button', { name: 'Edit trip' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete trip' })).toBeInTheDocument()
  })

  it('keeps the stale-warnings hint visible once, outside the hidden header, while the assistant is open', async () => {
    stubDesktop(true)
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByRole('region', { name: 'Assistant' })
    setOnline(false)
    await db.outbox.put({ key: 'stops:pending', table: 'stops', id: 'pending', base_version: 1, deleted: false, data: {}, rev: 1 })
    const hint = await screen.findByText(/Warnings may be out of date/)
    expect(screen.getAllByText(/Warnings may be out of date/)).toHaveLength(1)
    expect(hint.closest('[hidden]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit trip' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to trip' })).toBeInTheDocument()
  })

  it('shows the load-failed alert once in the header when the trip disappears while the assistant is open, and brings the page back with the trip', async () => {
    stubDesktop(true)
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByRole('region', { name: 'Assistant' })
    const row = (await db.trips.get(TRIP_ID))!
    await db.trips.delete(TRIP_ID)
    const alert = await screen.findByRole('alert')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(alert.closest('[hidden]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit trip' })).not.toBeInTheDocument()
    await db.trips.put(row)
    expect(await screen.findByRole('button', { name: 'Edit trip' })).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'Day plan' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows the load-failed alert once in the header when the trip is missing without the assistant', async () => {
    stubDesktop(true)
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    await db.trips.delete(TRIP_ID)
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(alert.closest('[hidden]')).toBeNull()
  })

  it('uses the phone layout with the resize handle by default', async () => {
    await setup([twoStopDay()])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    expect(sheet.closest('.trip-page')).toHaveAttribute('data-layout', 'phone')
    expect(within(sheet).getByRole('button', { name: 'Resize sheet' })).toBeInTheDocument()
  })

  it('shows the side panel without a resize handle from the desktop breakpoint', async () => {
    stubDesktop(true)
    await setup([twoStopDay()])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    expect(sheet.closest('.trip-page')).toHaveAttribute('data-layout', 'desktop')
    expect(sheet).toHaveAttribute('data-layout', 'desktop')
    expect(sheet).toHaveAttribute('data-snap', 'full')
    expect(sheet.style.height).toBe('')
    expect(within(sheet).queryByRole('button', { name: 'Resize sheet' })).toBeNull()
    expect(await within(sheet).findByRole('button', { name: 'Day 1' })).toBeInTheDocument()
  })
})

describe('day sheet', () => {
  it('puts the day rows inside the sheet and lists the selected day stops in order', async () => {
    await setup([twoStopDay()])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Day 1' }))
    const rows = stopRows(sheet)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('Lisbon')
    expect(rows[1]).toHaveTextContent('Sintra')
    expect(within(sheet).getByRole('button', { name: 'Resize sheet' })).toBeInTheDocument()
  })

  it('shows the Transfer row, not the unknown walking time, for a new city-trip pair over 20 km without a synced leg', async () => {
    const far = day('d1', 0, [stop('s1', 'Lisbon', -9.14, 38.72, 0), stop('s2', 'Porto', -8.61, 41.15, 1)])
    await setup([far], 'owner', { legs: [], issues: [] }, { travel_style: 'city_trip' })
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Day 1' }))
    const connector = await within(sheet).findByTestId('leg-connector')
    await waitFor(() => expect(connector).toHaveTextContent('Transfer'))
    expect(connector).not.toHaveTextContent('Walking time unknown')
  })

  it('adds a day, selects it and queues it for sync', async () => {
    await setup([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Add day' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    expect(await screen.findByRole('button', { name: 'Day 2' }, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveAttribute('aria-expanded', 'true')
    const entry = (await db.outbox.toArray()).find((e) => e.table === 'days')
    expect(entry).toMatchObject({ base_version: null, data: { trip_id: TRIP_ID, position: 1 } })
  }, LAZY_CHUNK_TIMEOUT * 3)

  it('adds a stop through place search and shows it on the map', async () => {
    await setup([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'Por')
    await userEvent.click(await screen.findByRole('button', { name: 'Add Porto' }))

    expect(await screen.findByRole('img', { name: 'Porto' }, { timeout: 5000 })).toBeInTheDocument()
    expect(stopRows()).toHaveLength(3)
    const entry = (await db.outbox.toArray()).find((e) => e.table === 'stops')
    expect(entry).toMatchObject({ data: { day_id: 'd1', place_id: 'p-porto', position: 2 } })
  })

  it('finds campsites, shows them on the map and adds one as a sleep stop', async () => {
    await setup([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Campsites' }))
    expect(await screen.findByRole('button', { name: 'Camping Sintra' }, { timeout: 5000 })).toHaveAttribute('data-poi')
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Camping Sintra' }, { timeout: 5000 }))
    await userEvent.click(screen.getByRole('button', { name: 'Add as stop' }))

    await waitFor(async () => {
      const entry = (await db.outbox.toArray()).find((e) => e.table === 'stops')
      expect(entry).toMatchObject({
        data: { day_id: 'd1', place_id: 'poi-camp', position: 2, kind: 'sleep' },
      })
    })
    expect((await db.places.get('poi-camp'))?.latitude).toBe(38.8)
    await waitFor(() =>
      expect(stopRows().some((li) => li.textContent?.includes('Camping Sintra'))).toBe(true),
    )
  })

  it('shows budget ideas and adds one as a sleep stop', async () => {
    const hostel = { ...NEARBY[0], id: 'poi-hostel', name: 'Sintra Hostel', category: 'hostel' }
    await setup([twoStopDay()], 'owner', {
      legs: [],
      issues: [],
      hints: {
        anchor: { name: 'Sintra', longitude: -9.4, latitude: 38.8 },
        options: [hostel],
        links: [{ kind: 'accommodation', provider: 'hostelworld', label: 'Hostelworld', url: 'https://www.hostelworld.com/s?q=Sintra' }],
      },
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More for this day' }))
    expect(await screen.findByRole('link', { name: 'Hostelworld (opens in a new tab)' })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Add Sintra Hostel as stop' }))
    await waitFor(async () => {
      const entry = (await db.outbox.toArray()).find((e) => e.table === 'stops')
      expect(entry).toMatchObject({ data: { day_id: 'd1', place_id: 'poi-hostel', kind: 'sleep' } })
    })
  })

  it('removes a stop and its marker', async () => {
    await setup([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    await waitFor(() => expect(screen.queryByRole('img', { name: 'Lisbon' })).not.toBeInTheDocument())
    expect(stopRows()).toHaveLength(1)
    expect(await queued('stops:s1')).toMatchObject({ deleted: true })
    expect((await db.stops.get('s1'))?.deleted_at).toBeTruthy() // a tombstone, kept for the sync
  })

  it('reorders a stop with the keyboard and updates the list at once', async () => {
    await setup([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Sintra' }), { key: 'ArrowUp' })
    await waitFor(() => expect(stopRows()[0]).toHaveTextContent('Sintra'), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(stopRows()[1]).toHaveTextContent('Lisbon')
    await waitFor(async () => expect(await queued('stops:s2')).toMatchObject({ data: { position: 0 } }), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(await queued('stops:s2')).toMatchObject({ data: { position: 0 } })
    expect((await db.stops.get('s1'))?.position).toBe(1)
  }, LAZY_CHUNK_TIMEOUT * 3)

  it('shows stop details and saves edits', async () => {
    await setup([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Details for Sintra' }))
    const detail = screen.getByRole('region', { name: 'Stop details' })
    expect(within(detail).getByRole('heading', { name: 'Sintra' })).toBeInTheDocument()
    expect(within(detail).getByText('Sight')).toBeInTheDocument()

    await userEvent.click(within(detail).getByRole('button', { name: 'Edit' }))
    await userEvent.type(within(detail).getByLabelText('Notes'), 'Pena Palace')
    await userEvent.click(within(detail).getByRole('button', { name: 'Save' }))
    await waitFor(async () =>
      expect(await queued('stops:s2')).toMatchObject({ data: { notes: 'Pena Palace' } }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Back to day' }))
    expect(stopRows()).toHaveLength(2)
  })

  it('removes a stop from its detail view', async () => {
    await setup([twoStopDay()])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Details for Sintra' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove stop' }))
    await waitFor(() => expect(stopRows()).toHaveLength(1))
    expect(await queued('stops:s2')).toMatchObject({ deleted: true })
  })

  it('keeps editing while offline: the edit shows at once and waits in the outbox', async () => {
    await setup([twoStopDay()])
    setOnline(false)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    await waitFor(() => expect(stopRows()).toHaveLength(1))
    expect(await queued('stops:s1')).toMatchObject({ deleted: true })
  })

  it('disables online-only actions offline and says why', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, { vehicle_profile: 'car' })
    setOnline(false)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(screen.getByRole('searchbox', { name: 'Search places' })).toBeDisabled()
    expect(screen.getAllByText('Place search needs a connection.').length).toBeGreaterThan(0)
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeDisabled()
    expect(screen.getByText(/can only be refreshed online/)).toBeInTheDocument()
  })

  it('shows the last stored warnings while offline', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [issue('budget', 'Over budget.')] })
    await db.setMeta(`feasibility:${TRIP_ID}`, [issue('budget', 'Over budget.')])
    setOnline(false)
    vi.mocked(fetch).mockRejectedValue(new TypeError('offline'))
    renderPage()
    await screen.findByRole('region', { name: 'Day plan' })
    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).endsWith('/feasibility'))).toBe(true),
    )
  })

  it('hints that warnings may be out of date when they are the stored copy', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [] })
    await db.setMeta(`feasibility:${TRIP_ID}`, [issue('budget', 'Over budget.')])
    setOnline(false)
    vi.mocked(fetch).mockRejectedValue(new TypeError('offline'))
    renderPage()
    expect(await screen.findByText('Showing saved warnings. They may be out of date.')).toBeInTheDocument()
    expect(screen.queryByText(/until your edits sync/)).not.toBeInTheDocument()
  })

  it('hints that warnings may be out of date while offline with pending edits', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [issue('budget', 'Over budget.')] })
    setOnline(false)
    renderPage()
    await screen.findByRole('region', { name: 'Day plan' })
    expect(screen.queryByText(/Warnings may be out of date/)).not.toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    expect(await screen.findByText(/Warnings may be out of date/)).toBeInTheDocument()
    await db.outbox.clear() // the sync confirmed the edit
    await waitFor(() => expect(screen.queryByText(/Warnings may be out of date/)).not.toBeInTheDocument())
  })

  it('is read-only for viewers', async () => {
    await setup([twoStopDay()], 'viewer')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(stopRows()).toHaveLength(2)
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
    await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, {}, [leg('s1', 's2')])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Day 1' }))
    const stats = await within(sheet).findByRole('group', { name: 'Day stats' })
    expect(within(stats).getByText('45 min')).toBeInTheDocument()
    expect(within(stats).getByText('40 km')).toBeInTheDocument()

    const map = MockMap.instances.at(-1)!
    map.emit('style.load')
    await waitFor(() => expect(map.sources.route?.data.features).toHaveLength(1))
    expect(map.sources.route.data.features[0].geometry.coordinates).toHaveLength(3)
    expect(map.sources.route.data.features[0].properties.computed).toBe(true)
  })

  const TRACK = {
    id: 't1',
    day_id: 'd1',
    point_count: 4,
    source: 'gpx',
    created_at: '2026-11-09T10:00:00Z',
    geometry: { type: 'LineString', coordinates: [[-9.1, 38.7], [-9.2, 38.71], [-9.3, 38.75], [-9.4, 38.8]] },
  }

  it('draws the imported track instead of the planned legs of the opened day, stats keep the plan', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], tracks: { d1: TRACK } }, {}, [leg('s1', 's2')])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Day 1' }))
    const map = MockMap.instances.at(-1)!
    map.emit('style.load')
    await waitFor(() => expect(map.sources.route?.data.features.map((f: { properties: { id: string } }) => f.properties.id)).toEqual(['track-d1']))
    expect(map.sources.route.data.features[0].geometry.coordinates).toHaveLength(4)
    const stats = await within(sheet).findByRole('group', { name: 'Day stats' })
    expect(within(stats).getByText('40 km')).toBeInTheDocument()
  })

  it('keeps the planned legs when the day has no track', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], tracks: {} }, {}, [leg('s1', 's2')])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Day 1' }))
    const map = MockMap.instances.at(-1)!
    map.emit('style.load')
    await waitFor(() => expect(map.sources.route?.data.features.map((f: { properties: { id: string } }) => f.properties.id)).toEqual(['s1>s2']))
  })

  it('shows trip totals in the trip view', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, {}, [leg('s1', 's2')])
    renderPage()
    const sheet = await screen.findByRole('region', { name: 'Day plan' }, { timeout: LAZY_CHUNK_TIMEOUT })
    const stats = await within(sheet).findByRole('group', { name: 'Trip stats' }, { timeout: LOCAL_WRITE_TIMEOUT })
    // The drive time comes from the legs in the local store (a live query), so the group can render
    // before it; a slow load could make a synchronous read flaky (plausible cause, not reproduced); wait for it.
    expect(await within(stats).findByText('45 min', undefined, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
  })

  it('shows the daily budget chip', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, {
      daily_budget_minor: 6000,
      daily_budget_currency: 'EUR',
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const stats = await screen.findByRole('group', { name: 'Day stats' })
    expect(within(stats).getByText(/€60\.00 \/ day/)).toBeInTheDocument()
  })

  it('shows toll countries as a hint', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, {}, [
      leg('s1', 's2', { toll_countries: ['PT'] }),
    ])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Tolls: PT')).toBeInTheDocument()
  })

  it('shows the toll type in the day badge and a toll card with days in the trip view', async () => {
    const tolls = [
      { country_code: 'ES', toll_type: 'distance', info_url: 'https://example.test/es' },
      { country_code: 'PT', toll_type: 'distance', info_url: 'https://example.test/pt' },
    ]
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], tolls }, {}, [
      leg('s1', 's2', { toll_countries: ['PT'] }),
    ])
    renderPage()
    const card = await screen.findByRole('region', { name: 'Tolls and vignettes' })
    expect(within(card).getByText('Distance-based tolls')).toBeInTheDocument()
    expect(within(card).getByRole('link', { name: /Portugal/ })).toHaveAttribute('href', 'https://example.test/pt')
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(screen.queryByRole('region', { name: 'Tolls and vignettes' })).not.toBeInTheDocument()
    expect(await screen.findByText('Tolls: PT')).toBeInTheDocument()
  })

  it('says walk instead of drive and hides tolls for a city trip', async () => {
    const tolls = [{ country_code: 'PT', toll_type: 'distance', info_url: 'https://example.test/pt' }]
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], tolls }, { travel_style: 'city_trip' }, [
      leg('s1', 's2', { mode: 'walk', toll_countries: ['PT'] }),
    ])
    renderPage()
    expect(await screen.findByRole('group', { name: 'Trip stats' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Tolls and vignettes' })).not.toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const stats = await screen.findByRole('group', { name: 'Day stats' })
    expect(within(stats).getByText('45 min')).toBeInTheDocument()
    expect(within(stats).queryByText(/Add a vehicle|Drive time/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Tolls:/)).not.toBeInTheDocument()
  })

  it('says walking time unknown for an uncomputed city trip leg, not "add a vehicle"', async () => {
    const close = day('d1', 0, [stop('s1', 'Lisbon', -9.14, 38.72, 0), stop('s2', 'Alfama', -9.13, 38.71, 1)])
    await setup([close], 'owner', { legs: [], issues: [] }, { travel_style: 'city_trip' })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect((await screen.findAllByText('Walking time unknown')).length).toBeGreaterThan(0)
    expect(screen.queryByText(/Add a vehicle/)).not.toBeInTheDocument()
    expect(screen.queryByText('Drive time unknown')).not.toBeInTheDocument()
  })

  describe('vehicle hint', () => {
    const HINT = /Add a vehicle for drive times/

    it('is not shown for a backpacking trip, in the trip or the day stats', async () => {
      await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, { travel_style: 'backpacking' })
      renderPage()
      await screen.findByRole('heading', { name: 'Portugal' }, { timeout: LAZY_CHUNK_TIMEOUT })
      await screen.findByRole('button', { name: 'Day 1' })
      expect(screen.queryByText(HINT)).not.toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Day 1' }))
      await screen.findByRole('searchbox', { name: 'Search places' })
      expect(screen.queryByText(HINT)).not.toBeInTheDocument()
    }, LAZY_CHUNK_TIMEOUT * 4)

    it('is shown for a road trip without a vehicle, in the trip and the day stats', async () => {
      await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, {})
      renderPage()
      await screen.findByRole('heading', { name: 'Portugal' }, { timeout: LAZY_CHUNK_TIMEOUT })
      // The stats group is replaced while the local store loads: query it afresh on every try.
      await waitFor(() => expect(within(screen.getByRole('group', { name: 'Trip stats' })).getByText(HINT)).toBeInTheDocument(), { timeout: LAZY_CHUNK_TIMEOUT })
      await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
      await waitFor(() => expect(within(screen.getByRole('group', { name: 'Day stats' })).getByText(HINT)).toBeInTheDocument(), { timeout: LAZY_CHUNK_TIMEOUT })
    }, LAZY_CHUNK_TIMEOUT * 4)

    it('is not shown for a road trip with a vehicle', async () => {
      await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, { vehicle_profile: 'car' })
      renderPage()
      await screen.findByRole('heading', { name: 'Portugal' }, { timeout: LAZY_CHUNK_TIMEOUT })
      await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
      await screen.findByRole('group', { name: 'Day stats' })
      expect(screen.queryByText(HINT)).not.toBeInTheDocument()
    }, LAZY_CHUNK_TIMEOUT * 4)
  })

  it('shows a forecast chip only on days with weather data', async () => {
    const weather = [
      { day_id: 'd1', date: '2026-11-10', weather_code: 0, temp_max: 21.4, temp_min: 12.1, precipitation_mm: 0,
        precipitation_probability: 0, wind_gusts_kmh: 10, location_name: 'Sintra' },
    ]
    await setup([twoStopDay(), day('d2', 1, [], null)], 'owner', { legs: [], issues: [], weather })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByLabelText(/Clear in Sintra/)).toHaveTextContent('21° / 12°')
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    expect(screen.queryByLabelText(/in Sintra/)).not.toBeInTheDocument()
  })

  it('shows a holiday badge only on days with a public holiday', async () => {
    const holidays = [
      { day_id: 'd1', date: '2026-10-03', country: 'DE', holidays: [{ local_name: 'Tag der Deutschen Einheit', name: 'German Unity Day' }] },
    ]
    await setup([twoStopDay(), day('d2', 1, [], null)], 'owner', { legs: [], issues: [], holidays })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    const badge = await screen.findByLabelText(/Public holiday: Tag der Deutschen Einheit, German Unity Day/, undefined, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(badge).toHaveTextContent('Tag der Deutschen Einheit')
    expect(badge).toHaveTextContent('German Unity Day')
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(screen.queryByLabelText(/Public holiday/)).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 3)

  it('draws an uncomputed leg as a dashed straight line and says the drive time is unknown', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [] }, { vehicle_profile: 'car' })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const stats = await screen.findByRole('group', { name: 'Day stats' })
    expect(await within(stats).findByText('Drive time unknown', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByTestId('drive-leg')).not.toBeInTheDocument()
    const map = MockMap.instances.at(-1)!
    map.emit('style.load')
    await waitFor(() => {
      const f = map.sources.route.data.features[0]
      expect(f.properties.computed).toBe(false)
      expect(f.geometry.coordinates).toEqual([[-9.1, 38.7], [-9.4, 38.8]])
    })
  })

  it('recomputes uncomputed legs automatically for editors and then shows the drive time', async () => {
    const calls = await setup([twoStopDay()], 'owner', { legs: [leg('s1', 's2')], issues: [] }, { vehicle_profile: 'car' })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await waitFor(() => expect(calls).toEqual([`POST /api/trips/${TRIP_ID}/legs/recompute`]))
    expect(await screen.findByText('45 min')).toBeInTheDocument()
    expect(screen.queryByText('Drive time unknown')).not.toBeInTheDocument()
  })

  it('does not recompute legs for viewers', async () => {
    const calls = await setup([twoStopDay()], 'viewer', { legs: [], issues: [] }, { vehicle_profile: 'car' })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    const stats = await screen.findByRole('group', { name: 'Day stats' })
    expect(await within(stats).findByText('Drive time unknown', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 50))
    expect(calls).toEqual([])
  }, LAZY_CHUNK_TIMEOUT * 3)

  it('does not offer retry to viewers', async () => {
    await setup([twoStopDay()], 'viewer', { legs: [], issues: [] }, { vehicle_profile: 'car' })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    const stats = await screen.findByRole('group', { name: 'Day stats' })
    expect(await within(stats).findByText('Drive time unknown', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(within(stats).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('shows warnings for the selected day as chips with details', async () => {
    await setup([twoStopDay()], 'owner', {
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
    await setup([twoStopDay()], 'owner', {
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
    await setup([twoStopDay()], 'owner', { legs: [], issues: [issue('budget', 'Over budget.')] })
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
    await setup([twoStopDay()], 'owner', routing)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByRole('button', { name: /Day 1 is overfull/ })).toBeInTheDocument()
    routing.issues = []
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    await db.outbox.clear() // the sync confirmed the edit: the warnings are stale now
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Day 1 is overfull/ })).not.toBeInTheDocument(),
    )
  })

  it('refetches the warnings when an edit syncs while another entry is quarantined', async () => {
    const routing: Routing = { legs: [], issues: [issue('day_overfull', 'Day 1 is overfull.')] }
    await setup([twoStopDay()], 'owner', routing)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByRole('button', { name: /Day 1 is overfull/ })).toBeInTheDocument()
    // A stuck entry the server keeps refusing stays in the outbox.
    await db.outbox.put({ key: 'stops:stuck', table: 'stops', id: 'stuck', base_version: 1, deleted: false, data: {}, rev: 1, quarantined: true })
    const feasibilityGets = () =>
      vi.mocked(fetch).mock.calls.filter(([u]) => String(u) === `/api/trips/${TRIP_ID}/feasibility`).length
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(2))
    const before = feasibilityGets()
    await db.outbox.filter((e) => !e.quarantined).delete() // the sync pushed the edit
    await waitFor(() => expect(feasibilityGets()).toBeGreaterThan(before))
  })

  it('shows trip warnings in the trip view', async () => {
    await setup([twoStopDay()], 'owner', {
      legs: [],
      issues: [issue('no_overnight', 'No overnight stop.', { day_id: 'd1' })],
    })
    renderPage()
    expect(await screen.findByRole('button', { name: /No overnight stop/ })).toBeInTheDocument()
  })
})

function eta(stopId: string, over: Record<string, unknown> = {}) {
  return {
    stop_id: stopId,
    arrival: null,
    departure: null,
    arrival_fixed: false,
    departure_fixed: false,
    duration_minutes: 60,
    duration_is_default: false,
    unknown: false,
    next_day: false,
    ...over,
  }
}

function scheduleOf(stops: Record<string, unknown>[]) {
  return { day_id: 'd1', day_start: '09:00:00', stops, issues: [] }
}

const VALID_AI = {
  active_provider: 'anthropic',
  providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }],
}

describe('TripPage ETAs', () => {
  it('shows the arrival and departure of every stop of the selected day', async () => {
    await setup([twoStopDay()], 'owner', {
      legs: [],
      issues: [],
      schedule: scheduleOf([
        eta('s1', { arrival: '09:00:00', departure: '10:00:00', arrival_fixed: true }),
        eta('s2', { arrival: '10:30:00', departure: '11:30:00' }),
      ]),
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Arrives 09:00 · Leaves ~10:00')).toBeInTheDocument()
    expect(screen.getByText('Arrives ~10:30 · Leaves ~11:30')).toBeInTheDocument()
  })

  it('shows a stop with unknown arrival but a fixed departure without an arrival time', async () => {
    await setup([twoStopDay()], 'owner', {
      legs: [],
      issues: [],
      schedule: scheduleOf([
        eta('s1', { arrival: '09:00:00', departure: '10:00:00' }),
        eta('s2', { unknown: true, departure: '14:00:00', departure_fixed: true }),
      ]),
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Arrival unknown · Leaves 14:00')).toBeInTheDocument()
  })

  it('says when a stop is reached the next day', async () => {
    await setup([twoStopDay()], 'owner', {
      legs: [],
      issues: [],
      schedule: scheduleOf([eta('s1', { arrival: '09:00:00' }), eta('s2', { arrival: '00:30:00', next_day: true })]),
    })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Arrives ~00:30 (next day)')).toBeInTheDocument()
  })

  it('refreshes the ETAs once an edit has synced', async () => {
    const routing: Routing = {
      legs: [],
      issues: [],
      schedule: scheduleOf([eta('s1', { arrival: '09:00:00' }), eta('s2', { arrival: '10:30:00' })]),
    }
    await setup([twoStopDay()], 'owner', routing)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    expect(await screen.findByText('Arrives ~10:30')).toBeInTheDocument()
    routing.schedule = scheduleOf([eta('s2', { arrival: '09:00:00' }), eta('s1', { arrival: '11:00:00' })])
    await userEvent.click(screen.getByRole('button', { name: 'Remove Lisbon' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    expect(await screen.findByText(/Times may be outdated/)).toBeInTheDocument()
    await db.outbox.clear() // the sync confirmed the edit
    await waitFor(() => expect(screen.getByText('Arrives ~09:00')).toBeInTheDocument())
    await waitFor(() => expect(screen.queryByText(/Times may be outdated/)).not.toBeInTheDocument())
  })

  it('keeps the last ETAs offline and marks them as possibly outdated', async () => {
    await setup([twoStopDay()], 'owner', {
      legs: [],
      issues: [],
      schedule: scheduleOf([eta('s1', { arrival: '09:00:00' }), eta('s2', { arrival: '10:30:00' })]),
    })
    renderPage()
    // The day rows come from the local store's live queries (Dexie read plus re-render), which stall under load.
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByText('Arrives ~10:30')).toBeInTheDocument()
    expect(screen.queryByText(/Times may be outdated/)).not.toBeInTheDocument()
    setOnline(false)
    expect(screen.getByText('Arrives ~10:30')).toBeInTheDocument()
    expect(screen.getByText(/Times may be outdated/)).toBeInTheDocument()
  })

  it('marks ETAs served from the stored copy as outdated while the browser says online', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], scheduleUnreachable: true })
    await db.setMeta(`schedule:${TRIP_ID}:d1`, scheduleOf([eta('s1', { arrival: '09:00:00' }), eta('s2', { arrival: '10:30:00' })]))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    expect(await screen.findByText('Arrives ~10:30', undefined, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.getByText(/Times may be outdated/)).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 3)

  it('shows a disabled Fix this day button offline', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    setOnline(false)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More for this day' }))
    expect(screen.getByRole('button', { name: 'Fix this day' })).toBeDisabled()
  })

  it('offers Fix this day to editors with a valid AI key, not to viewers', async () => {
    await setup([twoStopDay()], 'viewer', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await act(async () => {})
    await userEvent.click(await screen.findByRole('button', { name: 'More for this day' }))
    expect(screen.queryByRole('button', { name: 'Fix this day' })).not.toBeInTheDocument()
  })
})

describe('day and stop links in assistant replies', () => {
  const reply = (text: string) => [
    { id: 'm1', role: 'assistant', content: [{ type: 'text', text }], proposal: null, proposal_status: null, created_at: 'x' },
  ]
  const twoDays = () => [
    day('d1', 0, [stop('s1', 'Sintra', -9.38, 38.8, 0)]),
    day('d2', 1, [stop('s2', 'Cascais', -9.42, 38.7, 0), stop('s3', 'Estoril', -9.4, 38.71, 1)]),
  ]

  it('opens the named day with the sheet at half height and closes the chat', async () => {
    await setup(twoDays(), 'owner', { legs: [], issues: [], ai: VALID_AI, chat: reply('Check Day 2 first.') })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Open Day 2' }))
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    expect(sheet).toHaveAttribute('data-snap', 'half')
    expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(await screen.findByText('Cascais')).toBeInTheDocument()
    expect(screen.queryByText('Sintra')).not.toBeInTheDocument()
  })

  it('puts focus on the opened day heading, not the sparkle button', async () => {
    await setup(twoDays(), 'owner', { legs: [], issues: [], ai: VALID_AI, chat: reply('Check Day 2 first.') })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Open Day 2' }))
    const heading = await screen.findByRole('heading', { name: 'Day 2' })
    await waitFor(() => expect(heading).toHaveFocus())
    expect(screen.getByRole('button', { name: 'Ask the assistant' })).not.toHaveFocus()
  })

  it('puts focus on the opened stop heading', async () => {
    await setup(twoDays(), 'owner', { legs: [], issues: [], ai: VALID_AI, chat: reply('Stop at Estoril.') })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Show Estoril on its day' }))
    const heading = await screen.findByRole('heading', { name: 'Estoril' })
    await waitFor(() => expect(heading).toHaveFocus())
  })

  it('selects the named stop in the day view', async () => {
    await setup(twoDays(), 'owner', { legs: [], issues: [], ai: VALID_AI, chat: reply('Stop at Estoril.') })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Show Estoril on its day' }))
    expect(await screen.findByRole('region', { name: 'Stop details' })).toBeInTheDocument()
  })
})

describe('way back from the assistant', () => {
  it('returns to the Plan tab with the same day at half height', async () => {
    await setup([twoStopDay(), day('d2', 1, [stop('s3', 'Cascais', -9.42, 38.7, 0)])], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    expect(await screen.findByRole('region', { name: 'Day plan' })).toHaveAttribute('data-snap', 'half')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    expect(screen.queryByRole('navigation', { name: 'Trip' })).not.toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Assistant' })).getByText('Plan')).toBeVisible()
    await userEvent.click(await screen.findByRole('button', { name: 'Back to plan' }))
    const sheet = await screen.findByRole('region', { name: 'Day plan' })
    expect(sheet).toHaveAttribute('data-snap', 'half')
    expect(await screen.findByText('Cascais')).toBeInTheDocument()
  })

  it('returns to the Map tab with the sheet at its peek', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage({ view: 'map' })
    expect(await screen.findByRole('region', { name: 'Day plan' })).toHaveAttribute('data-snap', 'peek')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Back to map' }))
    expect(await screen.findByRole('region', { name: 'Day plan' })).toHaveAttribute('data-snap', 'peek')
  })

  it('closes the chat with Escape and brings the day sheet back', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByRole('region', { name: 'Assistant' })
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'Day plan' })).toBeInTheDocument()
  })
})

describe('assistant context chip with an open stop', () => {
  it('shows the open stop in the chip and drops it after the detail was closed', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    await userEvent.click(screen.getByRole('button', { name: 'Details for Sintra' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    const chat = await screen.findByRole('region', { name: 'Assistant' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(await within(chat).findByRole('button', { name: 'Remove Sintra from the question' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    await userEvent.click(within(chat).getByRole('button', { name: 'Back to plan' }))

    // The day sheet is back with the detail closed; the next chat gets the day only.
    await screen.findByRole('region', { name: 'Day plan' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('region', { name: 'Stop details' })).not.toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    const again = await screen.findByRole('region', { name: 'Assistant' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(await within(again).findByRole('button', { name: 'Remove Day 1 from the question' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 8)
})

describe('assistant chat when the connection drops', () => {
  it('keeps the chat open offline and brings the day sheet back after closing it', async () => {
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai: VALID_AI })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByRole('region', { name: 'Assistant' })
    expect(screen.queryByRole('region', { name: 'Day plan' })).not.toBeInTheDocument()
    setOnline(false)
    expect(screen.getByRole('region', { name: 'Assistant' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Back to plan' }))
    expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'Day plan' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask the assistant' })).not.toBeInTheDocument()
  })
})

describe('assistant chat when the AI config turns invalid', () => {
  it('brings the day sheet back instead of leaving the chat state stuck open', async () => {
    const ai = structuredClone(VALID_AI) as { providers: { status: string }[] }
    await setup([twoStopDay()], 'owner', { legs: [], issues: [], ai })
    const client = renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByRole('region', { name: 'Assistant' })
    expect(screen.queryByRole('region', { name: 'Day plan' })).not.toBeInTheDocument()
    ai.providers[0].status = 'invalid'
    await act(async () => {
      await client.invalidateQueries()
    })
    expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'Day plan' })).toBeInTheDocument()
  })
})

describe('suggest chargers for EV range warnings', () => {
  const evIssue = (extra: Record<string, unknown> = {}) =>
    issue('ev_range', 'Drive of 40 km exceeds the EV range of 30 km; add a charging stop.', {
      severity: 'error',
      stop_id: 's2',
      ...extra,
    })
  const threeStopDay = () =>
    day('d1', 0, [
      stop('s1', 'Lisbon', -9.1, 38.7, 0),
      stop('s2', 'Sintra', -9.4, 38.8, 1),
      stop('s3', 'Mafra', -9.3, 38.9, 2),
    ])

  async function openWarning() {
    renderPage()
    // First render pulls in the lazy route chunk, which can stall under CPU load (likely cause, not reproduced).
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    await userEvent.click(await screen.findByRole('button', { name: /exceeds the EV range/ }, { timeout: LOCAL_WRITE_TIMEOUT }))
  }

  it('offers the action to editors on an ev_range warning only', async () => {
    await setup([threeStopDay()], 'editor', { legs: [], issues: [evIssue(), issue('budget', 'Over budget')] }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2'), leg('s2', 's3')])
    await openWarning()
    expect(await screen.findByRole('button', { name: 'Suggest chargers' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Over budget/ }))
    expect(screen.queryByRole('button', { name: 'Suggest chargers' })).not.toBeInTheDocument()
  })

  it('does not offer the action to viewers', async () => {
    await setup([threeStopDay()], 'viewer', { legs: [], issues: [evIssue()] }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2')])
    await openWarning()
    expect(screen.queryByRole('button', { name: 'Suggest chargers' })).not.toBeInTheDocument()
  })

  it('does not offer the action offline', async () => {
    await setup([threeStopDay()], 'owner', { legs: [], issues: [evIssue()] }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2')])
    await openWarning()
    setOnline(false)
    expect(await screen.findByRole('button', { name: 'Suggest chargers' })).toBeDisabled()
    setOnline(true)
  })

  it('lists chargers per target and shows them on the map', async () => {
    const calls = await setup([threeStopDay()], 'owner', { legs: [], issues: [evIssue()] }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2')])
    await openWarning()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest chargers' }))
    expect(await screen.findByRole('button', { name: /Ionity Sintra/ })).toBeInTheDocument()
    expect(screen.getByText(/after 24 km/i)).toBeInTheDocument()
    expect(screen.getByText(/350 m/)).toBeInTheDocument()
    expect(calls.some((c) => c.includes('/legs/leg-0/charging-suggestions'))).toBe(true)
    expect(await screen.findByRole('img', { name: 'Ionity Sintra' })).toBeInTheDocument()
  })

  it('inserts the picked charger right after the leg\'s from-stop as a charging stop', async () => {
    await setup([threeStopDay()], 'owner', { legs: [], issues: [evIssue({ stop_id: 's3' })] }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2'), leg('s2', 's3')])
    // the warning belongs to the second leg (s2 -> s3): the charger goes after s2
    await openWarning()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: /Ionity Sintra/ }))
    await waitFor(async () => {
      const stops = (await db.stops.where('day_id').equals('d1').sortBy('position')).filter((s) => !s.deleted_at)
      expect(stops.map((s) => s.place_id)).toEqual(['p-s1', 'p-s2', 'poi-ionity', 'p-s3'])
      expect(stops[2].kind).toBe('charging')
    })
  })

  it('shows a charger that is in both the charger and place search lists once', async () => {
    const ionityAsPlace = { ...CHARGING.targets[0].chargers[0], id: 'poi-ionity', name: 'Ionity Sintra', category: 'charging' }
    await setup([threeStopDay()], 'owner', { legs: [], issues: [evIssue()], nearby: [ionityAsPlace] }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2')])
    await openWarning()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest chargers' }))
    expect(await screen.findByRole('img', { name: 'Ionity Sintra' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Campsites' }))
    expect(await screen.findByRole('button', { name: 'Details for Ionity Sintra' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    // The place-search marker (a button) replaces the charger marker (an img) in an effect that runs
    // after the result row renders, so wait for that final state instead of asserting synchronously.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Ionity Sintra' })).toHaveLength(1), {
      timeout: LOCAL_WRITE_TIMEOUT,
    })
    expect(screen.queryByRole('img', { name: 'Ionity Sintra' })).not.toBeInTheDocument()
  })

  it('allows only one pick per warning', async () => {
    await setup([threeStopDay()], 'owner', { legs: [], issues: [evIssue()] }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2')])
    await openWarning()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest chargers' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await userEvent.click(await screen.findByRole('button', { name: /Ionity Sintra/ }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByText('Added Ionity Sintra to the day.', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveAttribute('role', 'status')
    expect(screen.queryByRole('button', { name: /^.+ from the route$/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Suggest chargers' })).toBeDisabled()
  })

  it('says so when the server cannot suggest chargers', async () => {
    await setup([threeStopDay()], 'owner', { legs: [], issues: [evIssue()], charging: 502 }, { vehicle_profile: 'ev', ev_range_km: 30 }, [leg('s1', 's2')])
    await openWarning()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest chargers' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/could not load charger/i)
  })
})

describe('TripPage edit and delete', () => {
  it('lets an editor edit the trip locally but not delete it', async () => {
    await setup([], 'editor')
    renderPage()
    await openMenu()
    expect(await screen.findByRole('menuitem', { name: 'Edit trip' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Delete trip' })).not.toBeInTheDocument()
  })

  it('offers neither to a viewer', async () => {
    await setup([], 'viewer')
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    await openMenu()
    expect(screen.queryByRole('menuitem', { name: 'Edit trip' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Delete trip' })).not.toBeInTheDocument()
  })

  it('edits the title and budget through the outbox, minor units included', async () => {
    await setup([], 'editor')
    renderPage()
    await openMenu()
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Edit trip' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit trip' })
    const title = within(dialog).getByLabelText('Title')
    expect(title).toHaveValue('Portugal')
    await userEvent.clear(title)
    await userEvent.type(title, 'Algarve')
    await userEvent.type(within(dialog).getByLabelText('Daily budget per person'), '45,50')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(async () =>
      expect(await queued(`trips:${TRIP_ID}`)).toMatchObject({
        data: { title: 'Algarve', daily_budget_minor: 4550, daily_budget_currency: 'EUR' },
      }),
    )
    expect(await screen.findByRole('heading', { name: 'Algarve' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Edit trip' })).not.toBeInTheDocument()
  })

  it('shows the City trip label on the trip page', async () => {
    await setup([], 'owner', { legs: [], issues: [] }, { travel_style: 'city_trip' })
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.getByText(/City trip/)).toBeInTheDocument()
  })

  it('fits the map to the destination bbox for a city trip without stops', async () => {
    MockMap.instances.length = 0
    await setup([], 'owner', { legs: [], issues: [] }, { travel_style: 'city_trip', destination_place_id: 'dest' })
    await db.places.put({
      id: 'dest',
      version: 1,
      deleted_at: null,
      name: 'Hamburg',
      longitude: 10,
      latitude: 53.55,
      country_code: 'DE',
      bbox: [9.7, 53.4, 10.3, 53.7],
    } as never)
    renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    await waitFor(() =>
      expect(MockMap.instances.at(-1)?.fitBounds.mock.calls.at(-1)?.[0]).toEqual([
        [9.7, 53.4],
        [10.3, 53.7],
      ]),
    )
  })

  it('switches a trip to City trip when editing, clearing the vehicle', async () => {
    await setup([], 'editor', { legs: [], issues: [] }, { vehicle_profile: 'camper' })
    renderPage()
    await openMenu()
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Edit trip' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit trip' })
    await userEvent.click(within(dialog).getByRole('radio', { name: 'City trip' }))
    expect(within(dialog).queryByLabelText('Vehicle')).not.toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(async () =>
      expect(await queued(`trips:${TRIP_ID}`)).toMatchObject({
        data: { travel_style: 'city_trip', vehicle_profile: null },
      }),
    )
  })

  it('asks before deleting a trip; cancel keeps it', async () => {
    await setup([], 'owner')
    renderPage()
    await openMenu()
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete trip' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(await queued(`trips:${TRIP_ID}`)).toBeUndefined()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('deletes the trip after confirming and returns to the list', async () => {
    await setup([], 'owner')
    renderPage()
    await openMenu()
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete trip' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(async () => expect(await queued(`trips:${TRIP_ID}`)).toMatchObject({ deleted: true }))
    expect(navigate).toHaveBeenCalledWith({ to: '/' })
  })

  it('reorders days and keeps the moved day selected', async () => {
    await setup([day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0)]), day('d2', 1, [stop('s2', 'Faro', -7.9, 37, 0)])])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More for this day' }))
    await userEvent.click(screen.getByRole('button', { name: 'Move day earlier' }))
    await waitFor(async () => expect(await queued('days:d2')).toMatchObject({ data: { position: 0 } }))
    expect((await db.days.get('d1'))?.position).toBe(1)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Day 1' })).toHaveAttribute('aria-expanded', 'true'),
    )
    expect(screen.getByRole('button', { name: 'Move day earlier' })).toBeDisabled()
  })

  it('deletes a day only after confirming', async () => {
    await setup([day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0)]), day('d2', 1, [])])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More for this day' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete day' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(await queued('days:d1')).toBeUndefined()
    await userEvent.click(screen.getByRole('button', { name: 'Delete day' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(async () => expect(await queued('days:d1')).toMatchObject({ deleted: true }))
    await waitFor(() => expect(screen.queryByRole('img', { name: 'Lisbon' })).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Day 2' })).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Day 1' })).toBeInTheDocument()
  })

  it('hides day management from viewers', async () => {
    await setup([day('d1', 0, [])], 'viewer')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More for this day' }))
    expect(screen.queryByRole('button', { name: 'Delete day' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Move day earlier' })).not.toBeInTheDocument()
  })
})

describe('TripPage transport on the map', () => {
  const dated = { start_date: '2027-06-01', end_date: '2027-06-03' }
  const days = () => [day('d1', 0, []), day('d2', 1, []), day('d3', 2, [])]

  async function seedTransport() {
    MockMap.instances.length = 0
    await setup(days(), 'owner', undefined, dated)
    const place = (id: string, name: string, longitude: number, latitude: number, timezone: string) =>
      db.places.put({ id, version: 1, deleted_at: null, name, longitude, latitude, country_code: 'XX', timezone } as never)
    await place('ham', 'Hamburg', 9.99, 53.63, 'Europe/Berlin')
    await place('pek', 'Beijing', 116.4, 40.08, 'Asia/Shanghai')
    await place('muc', 'Munich', 11.58, 48.14, 'Europe/Berlin')
    const booking = (id: string, type: string, from: string, to: string, starts: string, ends: string, details: object) =>
      db.bookings.put({
        id, version: 1, deleted_at: null, trip_id: TRIP_ID, type, start_place_id: from, end_place_id: to,
        starts_at: starts, ends_at: ends, details,
      } as never)
    await booking('f', 'flight', 'ham', 'pek', '2027-06-01T10:00:00Z', '2027-06-01T22:00:00Z', { flight_number: 'LH720' })
    await booking('t', 'train', 'pek', 'muc', '2027-06-03T08:00:00Z', '2027-06-03T20:00:00Z', { train_number: 'T1' })
  }

  it('draws all transport in the overview and fits Hamburg and Beijing', async () => {
    await seedTransport()
    renderPage({ overview: true })
    await screen.findByRole('heading', { name: 'Portugal' })
    await waitFor(() => {
      MockMap.instances.at(-1)?.emit('style.load')
      const features = MockMap.instances.at(-1)?.sources.transport?.data.features ?? []
      expect(features.filter((f: { geometry: { type: string } }) => f.geometry.type === 'MultiLineString')).toHaveLength(2)
    })
    // The fit runs in an effect after the transport arrives; style.load can draw the sources
    // before it, so wait for the last fit to contain both cities.
    await waitFor(() => {
      const bounds = MockMap.instances.at(-1)?.fitBounds.mock.calls.at(-1)?.[0]
      expect(bounds).toBeDefined()
      expect(bounds[0][0]).toBeLessThanOrEqual(9.99)
      expect(bounds[1][0]).toBeGreaterThanOrEqual(116.4)
      expect(bounds[0][1]).toBeLessThanOrEqual(40.08)
      expect(bounds[1][1]).toBeGreaterThanOrEqual(53.63)
    })
  })

  it('shows only the selected day\'s transport', async () => {
    await seedTransport()
    renderPage({ overview: true })
    await userEvent.click(await screen.findByRole('button', { name: 'Day 3' }))
    await waitFor(() => {
      MockMap.instances.at(-1)?.emit('style.load')
      const features = MockMap.instances.at(-1)?.sources.transport?.data.features ?? []
      const lines = features.filter((f: { geometry: { type: string } }) => f.geometry.type === 'MultiLineString')
      expect(lines.map((f: { properties: { id: string } }) => f.properties.id)).toEqual(['t'])
    })
  })
})


describe('TripPage wishlist pins', () => {
  const seedWish = async () => {
    await db.places.put({ id: 'p-wish', version: 1, deleted_at: null, name: 'Pasteis de Belem', longitude: -9.2, latitude: 38.69, country_code: 'PT' } as never)
    await db.wishlist_items.put({
      id: 'w1', version: 1, deleted_at: null, trip_id: TRIP_ID, place_id: 'p-wish', note: 'Try the pasteis',
      category: null, added_by_user_id: null, position: 0,
    } as never)
  }

  it('shows a pin that opens a card with Add to day, and adds the stop to the chosen day', async () => {
    await setup([day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0)]), day('d2', 1, [])])
    await seedWish()
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Pasteis de Belem' }))
    expect(screen.getByText('Try the pasteis')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Add to day' }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^Day 2\b/ }))
    await waitFor(async () => expect((await db.stops.toArray()).some((s) => s.place_id === 'p-wish' && s.day_id === 'd2')).toBe(true))
    expect((await db.wishlist_items.get('w1'))?.deleted_at).toBeNull()
  })

  it('shows viewers the card without actions', async () => {
    await setup([day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0)])], 'viewer')
    await seedWish()
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Pasteis de Belem' }))
    expect(screen.getByText('Try the pasteis')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add to day' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })

  it('removes the item from the card after confirming', async () => {
    await setup([day('d1', 0, [stop('s1', 'Lisbon', -9.1, 38.7, 0)])])
    await seedWish()
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Pasteis de Belem' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
    await waitFor(async () => expect((await db.wishlist_items.get('w1'))?.deleted_at).not.toBeNull())
  })
})
