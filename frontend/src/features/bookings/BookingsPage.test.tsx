import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { db } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }
type Role = 'owner' | 'editor' | 'viewer'

const at = (d: number, h: number) => new Date(2026, 10, d, h).toISOString()

function booking(id: string, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, stop_id: null, type: 'train', provider: 'Renfe',
    confirmation_code: 'ABC123', starts_at: at(10, 8), ends_at: null, start_place_id: null, end_place_id: null,
    price_minor: 4550, currency: 'EUR', details: { seat: '12A' }, has_attachment: false, source: 'manual',
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
  }
}

const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

interface Call { method: string; url: string; body?: unknown }

async function setup(role: Role, rows: Record<string, unknown>[] = [], attachment?: { type: string }, serverRow?: Record<string, unknown>) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role })
  await db.setMeta('userId', 'u1')
  await db.days.bulkPut([
    { id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null },
    { id: 'd2', version: 1, deleted_at: null, trip_id: TRIP, position: 1, title: null, notes: null, overnight_stop_id: null },
  ])
  await db.places.put({ id: 'p1', version: 1, deleted_at: null, name: 'Bergen', longitude: 5, latitude: 60, country_code: 'NO' })
  await db.stops.put({ id: 's1', version: 1, deleted_at: null, day_id: 'd1', place_id: 'p1', position: 0, kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual' })
  await db.bookings.bulkPut(rows as never)
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    if (method === 'GET' && url.endsWith('/attachment') && attachment)
      return Promise.resolve(new Response(new Uint8Array([120]), { headers: { 'Content-Type': attachment.type } }))
    calls.push({ method, url, body: init?.body })
    if (method === 'GET' && serverRow && url === `/api/trips/${TRIP}/bookings/${serverRow.id}`) return Promise.resolve(Response.json(serverRow))
    if (method === 'POST' && url.endsWith('/attachment')) {
      const id = url.split('/').at(-2)!
      return Promise.resolve(Response.json(booking(id, { version: 2, has_attachment: true })))
    }
    if (method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }))
    return Promise.reject(new Error(`unexpected ${method} ${url}`))
  }))
  return { calls }
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubDesktop() {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
}

describe('notifications bell on bookings', () => {
  it('shows the bell beside the back link on the phone', async () => {
    await setup('owner', [booking('b1')])
    renderAt(`/trips/${TRIP}/bookings`)
    const bell = await screen.findByRole('button', { name: 'Notifications' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(bell.closest('.trip-backbar')).toContainElement(screen.getByRole('link', { name: 'Back to trip' }))
  })

  it('shows one bell on desktop, in the shared panel header and not in the page', async () => {
    await setup('owner', [booking('b1')])
    stubDesktop()
    renderAt(`/trips/${TRIP}/bookings`)
    await screen.findByText('Renfe', undefined, { timeout: LAZY_CHUNK_TIMEOUT })
    const bells = await screen.findAllByRole('button', { name: 'Notifications' })
    expect(bells).toHaveLength(1)
    expect(bells[0]?.closest('.trip-panel-header')).not.toBeNull()
  })
})

describe('bookings in the desktop panel', () => {
  it('lists bookings inside the shell panel without a back-to-trip link', async () => {
    await setup('owner', [booking('b1')])
    stubDesktop()
    renderAt(`/trips/${TRIP}/bookings`)
    await screen.findByText('Renfe', undefined, { timeout: LAZY_CHUNK_TIMEOUT })
    const page = document.querySelector('.trip-shell__panel .bookings')
    expect(page).toHaveAttribute('data-layout', 'desktop')
    expect(screen.queryByRole('link', { name: 'Back to trip' })).not.toBeInTheDocument()
  })

  it('keeps All bookings on the new booking page', async () => {
    await setup('owner')
    stubDesktop()
    renderAt(`/trips/${TRIP}/bookings/new`)
    expect(await screen.findByRole('link', { name: 'All bookings' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(document.querySelector('.trip-shell__panel .bookings')).toHaveAttribute('data-layout', 'desktop')
  })

  it('keeps All bookings on the booking detail page', async () => {
    await setup('owner', [booking('b1')])
    stubDesktop()
    renderAt(`/trips/${TRIP}/bookings/b1`)
    expect(await screen.findByRole('link', { name: 'All bookings' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(document.querySelector('.trip-shell__panel .bookings')).toHaveAttribute('data-layout', 'desktop')
  })
})

describe('bookings list', () => {
  it('groups bookings by trip day with an Undated group', async () => {
    await setup('owner', [
      booking('b1'),
      booking('b2', { type: 'campsite', provider: 'Fjord Camp', details: {}, starts_at: at(11, 15) }),
      booking('b3', { type: 'activity', provider: 'Kayak tour', details: {}, starts_at: null }),
    ])
    renderAt(`/trips/${TRIP}/bookings`)
    const day1 = await screen.findByRole('region', { name: /^Day 1/ }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(within(day1).getByText('Renfe')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: /^Day 2/ })).getByText('Fjord Camp')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Undated' })).getByText('Kayak tour')).toBeInTheDocument()
  })

  it('titles a train booking with its number and From and To', async () => {
    await setup('owner', [
      booking('b1', { type: 'train', provider: 'CP', start_place_id: 'p-lis', end_place_id: 'p-por', details: { train_number: 'IC 521' } }),
    ])
    await db.places.bulkPut([
      { id: 'p-lis', version: 1, deleted_at: null, name: 'Lisboa', longitude: 0, latitude: 0, country_code: 'PT' },
      { id: 'p-por', version: 1, deleted_at: null, name: 'Porto', longitude: 0, latitude: 0, country_code: 'PT' },
    ] as never)
    renderAt(`/trips/${TRIP}/bookings`)
    expect(await screen.findByText('IC 521 · Lisboa → Porto', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByText('CP')).toBeNull()
  })

  it('goes back to the trip overview, not to Today, during the trip dates', async () => {
    await setup('owner')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-11T12:00:00Z')) // inside the trip's dates
    try {
      const router = renderAt(`/trips/${TRIP}/bookings`)
      await userEvent.click(await screen.findByRole('link', { name: 'Back to trip' }, { timeout: LAZY_CHUNK_TIMEOUT }))
      expect(await screen.findByRole('heading', { name: 'Lofoten', level: 1 }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
      await new Promise((r) => setTimeout(r, 100))
      expect(router.state.location.pathname).toBe(`/trips/${TRIP}`)
      expect(router.state.location.search).toEqual({ overview: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows an empty state and hides adding from viewers', async () => {
    await setup('viewer')
    renderAt(`/trips/${TRIP}/bookings`)
    expect(await screen.findByText(/no bookings yet/i)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Add booking' })).not.toBeInTheDocument()
  })
})

describe('everyone / mine', () => {
  const rows = () => [
    booking('b-all', { provider: 'Everyone Bus' }),
    booking('b-me', { provider: 'My Flight', traveller_ids: ['u1'] }),
    booking('b-bo', { provider: 'Bo Ferry', traveller_ids: ['u2'] }),
  ]

  it('Mine keeps bookings for everyone and for me, hides others; the choice is remembered per trip', async () => {
    localStorage.clear()
    await setup('viewer', rows())
    const user = userEvent.setup()
    const view = renderAt(`/trips/${TRIP}/bookings`)
    expect(await screen.findByText('Bo Ferry')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Mine' }))
    expect(screen.getByText('Everyone Bus')).toBeInTheDocument()
    expect(screen.getByText('My Flight')).toBeInTheDocument()
    expect(screen.queryByText('Bo Ferry')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true')
    view.navigate({ to: '/trips/$tripId', params: { tripId: TRIP }, search: { overview: true } })
    await screen.findByRole('heading', { name: 'Lofoten', level: 1 })
    await view.navigate({ to: '/trips/$tripId/bookings', params: { tripId: TRIP } })
    expect(await screen.findByText('My Flight')).toBeInTheDocument()
    expect(screen.queryByText('Bo Ferry')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Everyone' }))
    expect(screen.getByText('Bo Ferry')).toBeInTheDocument()
  })

  it('shows travellers on the booking for viewers without edit controls', async () => {
    await setup('viewer', [booking('b-bo', { provider: 'Bo Ferry', traveller_ids: ['u2'] })])
    renderAt(`/trips/${TRIP}/bookings/b-bo`)
    expect(await screen.findByText('Bo')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it('shows me as You among the travellers of a booking', async () => {
    await setup('viewer', [booking('b-both', { provider: 'Both Ferry', traveller_ids: ['u1', 'u2'] })])
    renderAt(`/trips/${TRIP}/bookings/b-both`)
    expect(await screen.findByText('You, Bo')).toBeInTheDocument()
  })

  it('works offline from local data', async () => {
    await setup('editor', rows())
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const user = userEvent.setup()
    renderAt(`/trips/${TRIP}/bookings`)
    await screen.findByText('Bo Ferry')
    await user.click(screen.getByRole('button', { name: 'Mine' }))
    expect(screen.queryByText('Bo Ferry')).not.toBeInTheDocument()
    expect(screen.getByText('My Flight')).toBeInTheDocument()
  })

  it('shows a loading state with Mine on while the user id is unknown, not every booking', async () => {
    localStorage.clear()
    localStorage.setItem(`rumbo:bookings-mine:${TRIP}`, '1')
    await setup('viewer', rows())
    await db.meta.delete('userId')
    renderAt(`/trips/${TRIP}/bookings`)
    expect(await screen.findByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('Everyone Bus')).not.toBeInTheDocument()
    expect(screen.queryByText('Bo Ferry')).not.toBeInTheDocument()
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull()
    await db.setMeta('userId', 'u1')
    expect(await screen.findByText('My Flight')).toBeInTheDocument()
    expect(screen.queryByText('Bo Ferry')).not.toBeInTheDocument()
    expect(screen.queryByText('Everyone Bus')).toBeInTheDocument()
  })
})

describe('traveller picker', () => {
  it('writes the chosen travellers on create; nobody chosen means everyone', async () => {
    await setup('editor')
    const user = userEvent.setup()
    renderAt(`/trips/${TRIP}/bookings/new`)
    const group = await screen.findByRole('group', { name: 'Who is it for?' })
    await user.click(await within(group).findByRole('checkbox', { name: 'Bo' }))
    await user.click(screen.getByRole('button', { name: 'Save booking' }))
    await screen.findByRole('heading', { name: 'Bookings' })
    const [entry] = await db.outbox.where('table').equals('bookings').toArray()
    expect(entry.data).toMatchObject({ traveller_ids: ['u2'] })
  })

  it('edits travellers of an existing booking and can reset to everyone', async () => {
    await setup('editor', [booking('b1', { traveller_ids: ['u2'] })])
    const user = userEvent.setup()
    renderAt(`/trips/${TRIP}/bookings/b1`)
    await user.click(await screen.findByRole('button', { name: 'Edit' }))
    const bo = await screen.findByRole('checkbox', { name: 'Bo' })
    expect(bo).toBeChecked()
    await user.click(bo)
    await user.click(screen.getByRole('button', { name: 'Save booking' }))
    await waitFor(async () => {
      const entries = await db.outbox.where('table').equals('bookings').toArray()
      expect(entries[0]?.data).toMatchObject({ traveller_ids: [] })
    })
  })
})

describe('booking form', () => {
  it('queues a new booking without links with the device time zone and leaves it to the server for a linked stop', async () => {
    await setup('editor')
    const user = userEvent.setup()
    renderAt(`/trips/${TRIP}/bookings/new`)
    await user.selectOptions(await screen.findByLabelText('Type'), 'other')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))
    await screen.findByRole('heading', { name: 'Bookings' })
    const [entry] = await db.outbox.where('table').equals('bookings').toArray()
    expect(entry.data).toMatchObject({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })
  })

  it('shows the fields of the chosen type and queues a create', async () => {
    await setup('editor')
    const user = userEvent.setup({ delay: null })
    renderAt(`/trips/${TRIP}/bookings/new`)
    await user.selectOptions(await screen.findByLabelText('Type', undefined, { timeout: LAZY_CHUNK_TIMEOUT }), 'flight')
    expect(screen.getByLabelText('Flight number')).toBeInTheDocument()
    expect(screen.queryByLabelText('Carriage')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/flight number/i)

    // paste instead of per-key typing: one step per field keeps the test independent of CPU speed
    for (const [label, value] of [['Flight number', 'LH123'], ['Provider', 'Lufthansa'], ['Price', '120.50']] as const) {
      await user.click(screen.getByLabelText(label))
      await user.paste(value)
    }
    await user.clear(screen.getByLabelText('Currency'))
    await user.paste('eur')
    await user.click(screen.getByLabelText('Starts'))
    await user.paste('2026-11-10T08:30')
    await user.selectOptions(screen.getByLabelText('Linked stop'), 's1')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    await screen.findByRole('heading', { name: 'Bookings' }, { timeout: LAZY_CHUNK_TIMEOUT })
    const [entry] = await db.outbox.where('table').equals('bookings').toArray()
    expect(entry.data).toMatchObject({
      trip_id: TRIP, type: 'flight', provider: 'Lufthansa', price_minor: 12050, currency: 'EUR',
      stop_id: 's1', details: { flight_number: 'LH123' },
      starts_at: new Date(2026, 10, 10, 8, 30).toISOString(),
    })
    expect(entry.base_version).toBeNull()
  })

  it('edits an existing booking', async () => {
    await setup('editor', [booking('b1')])
    const user = userEvent.setup()
    renderAt(`/trips/${TRIP}/bookings/b1`)
    await user.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('Carriage')).toBeInTheDocument()
    const provider = screen.getByLabelText('Provider')
    await user.clear(provider)
    await user.type(provider, 'Iryo')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))
    await screen.findByRole('heading', { name: 'Iryo' })
    expect((await db.outbox.get('bookings:b1'))?.data).toMatchObject({ provider: 'Iryo' })
  })

  it('does not offer editing to viewers', async () => {
    await setup('viewer', [booking('b1')])
    renderAt(`/trips/${TRIP}/bookings/b1`)
    await screen.findByRole('heading', { name: 'Renfe' })
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Ticket file')).not.toBeInTheDocument()
  })

  it('deletes after a confirmation', async () => {
    await setup('owner', [booking('b1')])
    const user = userEvent.setup()
    const router = renderAt(`/trips/${TRIP}/bookings/b1`)
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/trips/${TRIP}/bookings`))
    expect((await db.outbox.get('bookings:b1'))?.deleted).toBe(true)
  })
})

describe('ticket', () => {
  it('uploads a ticket with multipart form data and the CSRF-less apiFetch', async () => {
    const { calls } = await setup('editor', [booking('b1')])
    const user = userEvent.setup()
    renderAt(`/trips/${TRIP}/bookings/b1`)
    const file = new File(['%PDF'], 'ticket.pdf', { type: 'application/pdf' })
    await user.upload(await screen.findByLabelText('Ticket file'), file)
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url).toBe(`/api/trips/${TRIP}/bookings/b1/attachment`)
    expect((post.body as FormData).get('file')).toBeInstanceOf(File)
    expect(await screen.findByRole('button', { name: 'Remove ticket' })).toBeInTheDocument()
  })

  it('shows an image ticket inline', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:qr', revokeObjectURL: () => undefined }))
    await setup('editor', [booking('b1', { has_attachment: true })], { type: 'image/png' })
    renderAt(`/trips/${TRIP}/bookings/b1`)
    const img = await screen.findByRole('img', { name: 'Ticket' })
    expect(img).toHaveAttribute('src', 'blob:qr')
  })

  it('offers a PDF ticket as an Open ticket link', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:pdf', revokeObjectURL: () => undefined }))
    await setup('viewer', [booking('b1', { has_attachment: true })], { type: 'application/pdf' })
    renderAt(`/trips/${TRIP}/bookings/b1`)
    const link = await screen.findByRole('link', { name: 'Open ticket (opens in a new tab)' })
    expect(link).toHaveAttribute('href', 'blob:pdf')
  })

  it('opens a ticket from the local store without asking the network', async () => {
    const createObjectURL = vi.fn(() => 'blob:local')
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: () => undefined }))
    await setup('viewer', [booking('b1', { has_attachment: true })])
    await db.attachments.put({ booking_id: 'b1', trip_id: TRIP, version: 1, type: 'image/png', size: 3 })
    await db.attachment_files.put({ booking_id: 'b1', data: new Uint8Array([1, 2, 3]).buffer })
    renderAt(`/trips/${TRIP}/bookings/b1`)
    expect(await screen.findByRole('img', { name: 'Ticket' })).toHaveAttribute('src', 'blob:local')
    const blob = (createObjectURL.mock.calls as unknown as [Blob][])[0][0]
    expect(blob.type).toBe('image/png')
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/attachment'))).toHaveLength(0)
  })

  it('opens a stored PDF ticket offline', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:pdf-local', revokeObjectURL: () => undefined }))
    await setup('viewer', [booking('b1', { has_attachment: true })])
    await db.attachments.put({ booking_id: 'b1', trip_id: TRIP, version: 1, type: 'application/pdf', size: 4 })
    await db.attachment_files.put({ booking_id: 'b1', data: new Uint8Array([37, 80, 68, 70]).buffer })
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt(`/trips/${TRIP}/bookings/b1`)
    expect(await screen.findByRole('link', { name: 'Open ticket (opens in a new tab)' })).toHaveAttribute('href', 'blob:pdf-local')
  })

  it('goes to the network when the stored ticket is for an older version', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:fresh', revokeObjectURL: () => undefined }))
    await setup('viewer', [booking('b1', { version: 4, has_attachment: true })], { type: 'image/png' })
    await db.attachments.put({ booking_id: 'b1', trip_id: TRIP, version: 2, type: 'image/png', size: 3 })
    await db.attachment_files.put({ booking_id: 'b1', data: new Uint8Array([1, 2, 3]).buffer })
    renderAt(`/trips/${TRIP}/bookings/b1`)
    expect(await screen.findByRole('img', { name: 'Ticket' })).toHaveAttribute('src', 'blob:fresh')
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/attachment'))).toHaveLength(1)
  })

  it('says the ticket is not stored when offline without a local copy', async () => {
    await setup('viewer', [booking('b1', { has_attachment: true })])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt(`/trips/${TRIP}/bookings/b1`)
    expect(await screen.findByText(/not stored on this device/i)).toBeInTheDocument()
  })

  it('takes the server version after removing a ticket, so a later edit does not conflict', async () => {
    const server = booking('b1', { version: 5, has_attachment: false })
    await setup('editor', [booking('b1', { has_attachment: true })], { type: 'image/png' }, server)
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:qr', revokeObjectURL: () => undefined }))
    const user = userEvent.setup()
    renderAt(`/trips/${TRIP}/bookings/b1`)
    await user.click(await screen.findByRole('button', { name: 'Remove ticket' }))
    await screen.findByText('No ticket attached.')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.clear(screen.getByLabelText('Provider'))
    await user.type(screen.getByLabelText('Provider'), 'Iryo')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))
    await waitFor(async () => expect((await db.outbox.get('bookings:b1'))?.base_version).toBe(5))
  })

  it('disables upload offline and says why', async () => {
    await setup('editor', [booking('b1')])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt(`/trips/${TRIP}/bookings/b1`)
    expect(await screen.findByLabelText('Ticket file')).toBeDisabled()
    expect(screen.getByText(/tickets can only be added online/i)).toBeInTheDocument()
  })
})

describe('bookings across time zones', () => {
  const places = async () => {
    await db.places.bulkPut([
      { id: 'lis', version: 1, deleted_at: null, name: 'Lisbon', longitude: -9, latitude: 38, country_code: 'PT', timezone: 'Europe/Lisbon' },
      { id: 'mad', version: 1, deleted_at: null, name: 'Madrid', longitude: -3, latitude: 40, country_code: 'ES', timezone: 'Europe/Madrid' },
    ] as never)
  }
  const night = () =>
    booking('night', {
      provider: 'Lusitania', starts_at: '2026-11-10T22:10:00Z', ends_at: '2026-11-11T06:05:00Z', start_place_id: 'lis', end_place_id: 'mad', timezone: 'Europe/Lisbon',
    })

  it('shows +1 and the arrival zone for an overnight train in the list and on the detail page', async () => {
    await setup('owner', [night()])
    await places()
    renderAt(`/trips/${TRIP}/bookings`)
    const withText = (re: RegExp) => (_: string, el: Element | null) => !!el && el.children.length > 0 && el.matches('.bookings__meta, dd') && re.test(el.textContent ?? '')
    expect(await screen.findByText(withText(/07:05 AM \+1.*\(Europe\/Madrid\)/), undefined, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(screen.getByText('next day')).toHaveClass('visually-hidden')
    await userEvent.click(screen.getByRole('link', { name: /Lisbon → Madrid/ }))
    expect(await screen.findByText(withText(/10:10 PM – 07:05 AM \+1.*\(Europe\/Madrid\)/), undefined, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
  }, 20_000)

  it('shows the end date of a 3-night hotel', async () => {
    await setup('owner', [
      booking('hotel', { type: 'accommodation', provider: 'Hotel Sol', details: {}, starts_at: '2026-11-10T14:00:00Z', ends_at: '2026-11-13T10:00:00Z', timezone: 'Europe/Lisbon' }),
    ])
    renderAt(`/trips/${TRIP}/bookings`)
    expect(await screen.findByText(/02:00 PM – .*13.*, 10:00 AM/, undefined, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
  })
})

describe('import from file', () => {
  const importCall = (calls: Call[]) => calls.find((c) => c.method === 'POST' && c.url === '/api/inbox/files')
  const pdf = () => new File(['%PDF'], 'ticket.pdf', { type: 'application/pdf' })
  const LABEL = 'Booking file'

  async function arrange(role: Role, respond?: () => Response) {
    const { calls } = await setup(role, [booking('b1')])
    const inner = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/inbox/files') {
        calls.push({ method: init?.method ?? 'GET', url, body: init?.body })
        return Promise.resolve(respond ? respond() : Response.json({ id: 'f1', status: 'pending', kind: 'file', file_name: 'ticket.pdf', drafts: [] }, { status: 202 }))
      }
      if (url === '/api/inbox/emails') return Promise.resolve(Response.json([]))
      return inner(url, init)
    }))
    return calls
  }

  it('shows the action to editors', async () => {
    await setup('editor', [booking('b1')])
    renderAt(`/trips/${TRIP}/bookings`)
    expect(await screen.findByRole('button', { name: 'Import from file' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeEnabled()
  })

  it('hides the action from viewers', async () => {
    await setup('viewer', [booking('b1')])
    renderAt(`/trips/${TRIP}/bookings`)
    await screen.findByText('Renfe', undefined, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('button', { name: 'Import from file' })).toBeNull()
  })

  it('disables the action offline with a hint', async () => {
    await setup('owner', [booking('b1')])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt(`/trips/${TRIP}/bookings`)
    expect(await screen.findByRole('button', { name: 'Import from file' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeDisabled()
    expect(screen.getByText(/needs a connection/i)).toBeInTheDocument()
  })

  it('posts the file with the trip id and opens the review screen', async () => {
    const calls = await arrange('editor')
    const router = renderAt(`/trips/${TRIP}/bookings`)
    const input = await screen.findByLabelText(LABEL, undefined, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(input).toHaveAttribute('accept', expect.stringContaining('.pkpass'))
    await userEvent.upload(input, pdf())
    await waitFor(() => expect(importCall(calls)).toBeDefined())
    const form = importCall(calls)!.body as FormData
    expect(form.get('file')).toBeInstanceOf(File)
    expect(form.get('trip_id')).toBe(TRIP)
    await waitFor(() => expect(router.state.location.pathname).toBe('/inbox'))
  })

  it('announces the running import and keeps focus on the button', async () => {
    let release: (r: Response) => void = () => {}
    await arrange('editor', () => new Response(null))
    const inner = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) =>
      url === '/api/inbox/files' ? new Promise<Response>((r) => (release = r)) : inner(url, init)))
    renderAt(`/trips/${TRIP}/bookings`)
    await screen.findByRole('button', { name: 'Import from file' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await userEvent.upload(screen.getByLabelText(LABEL), pdf())
    expect(await screen.findByRole('status')).toHaveTextContent('Importing…')
    const busy = screen.getByRole('button', { name: 'Importing…' })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    expect(busy).not.toBeDisabled()
    busy.focus() // a disabled button could not take focus
    expect(busy).toHaveFocus()
    release(Response.json({ id: 'f1', status: 'pending', kind: 'file', file_name: 'a.pdf', drafts: [] }, { status: 202 }))
  })

  it.each([
    [415, 'unsupported_file_type', "This file type can't be imported. Use a PDF, JPEG, PNG, WebP, .pkpass or .ics file."],
    [413, 'error', 'This file is too large.'],
    [413, 'pdf_too_large', 'This PDF is too large to read. Use a file under 4 MB.'],
    [413, 'storage_quota_exceeded', 'Your storage is full. Delete documents, tickets or photos first.'],
    [403, 'AI_KEY_REQUIRED', 'Add your AI key to import PDFs and screenshots.'],
    [429, 'rate_limited', 'Too many uploads. Try again in a minute.'],
    [429, 'AI_DAILY_LIMIT', 'The daily AI limit is reached. Try again tomorrow.'],
    [404, 'not_found', 'This trip is not available for imports.'],
  ])('shows the text for %s %s', async (status, code, text) => {
    await arrange('editor', () => Response.json({ code, message: 'x' }, { status }))
    const router = renderAt(`/trips/${TRIP}/bookings`)
    await userEvent.upload(await screen.findByLabelText(LABEL, undefined, { timeout: LAZY_CHUNK_TIMEOUT }), pdf())
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(router.state.location.pathname).toBe(`/trips/${TRIP}/bookings`)
  })

  it('links to the AI settings when a key is required', async () => {
    await arrange('editor', () => Response.json({ code: 'AI_KEY_REQUIRED', message: 'x' }, { status: 403 }))
    renderAt(`/trips/${TRIP}/bookings`)
    await userEvent.upload(await screen.findByLabelText(LABEL, undefined, { timeout: LAZY_CHUNK_TIMEOUT }), pdf())
    expect(await screen.findByRole('link', { name: 'AI settings' })).toHaveAttribute('href', '/settings/ai')
  })
})

describe('import of a file imported before', () => {
  const LABEL = 'Booking file'
  const pdf = () => new File(['%PDF'], 'ticket.pdf', { type: 'application/pdf' })
  const item = { id: 'f1', received_at: '2026-11-09T10:00:00Z', subject: 'ticket.pdf', sender: '', status: 'pending', error: null, drafts: [], raw_available: true, kind: 'file', file_name: 'ticket.pdf' }

  async function arrange(respond: (url: string) => Response) {
    const { calls } = await setup('editor', [booking('b1')])
    const inner = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.startsWith('/api/inbox/files')) {
        calls.push({ method: init?.method ?? 'GET', url, body: init?.body })
        return Promise.resolve(respond(url))
      }
      if (url === '/api/inbox/emails') return Promise.resolve(Response.json([item]))
      return inner(url, init)
    }))
    const router = renderAt(`/trips/${TRIP}/bookings`)
    await userEvent.upload(await screen.findByLabelText(LABEL, undefined, { timeout: LAZY_CHUNK_TIMEOUT }), pdf())
    return { calls, router }
  }

  it('says that the file is already waiting and shows the existing entry', async () => {
    const { router } = await arrange(() => Response.json({ ...item, already_waiting: true }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/inbox'))
    const card = await screen.findByRole('article', { name: 'ticket.pdf' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(within(card).getByText('This file is already waiting for review.')).toHaveAttribute('role', 'status')
    expect(card).toHaveAccessibleDescription('This file is already waiting for review.')
    await waitFor(() => expect(card).toHaveFocus())
  })

  it('has no such message after a new upload', async () => {
    await arrange(() => Response.json({ ...item, already_waiting: false }, { status: 202 }))
    await screen.findByRole('article', { name: 'ticket.pdf' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByText('This file is already waiting for review.')).toBeNull()
  })

  it('tells that the bookings exist and imports again only on request', async () => {
    const { calls, router } = await arrange((url) =>
      url.endsWith('again=true')
        ? Response.json(item, { status: 202 })
        : Response.json({ code: 'file_already_imported', message: 'x' }, { status: 409 }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The bookings from this file were already added.')
    expect(router.state.location.pathname).toBe(`/trips/${TRIP}/bookings`)
    const uploads = () => calls.filter((c) => c.url.startsWith('/api/inbox/files'))
    expect(uploads().map((c) => c.url)).toEqual(['/api/inbox/files'])

    await userEvent.click(screen.getByRole('button', { name: 'Import again' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/inbox'))
    expect(uploads().map((c) => c.url)).toEqual(['/api/inbox/files', '/api/inbox/files?again=true'])
    const form = uploads()[1].body as FormData
    expect((form.get('file') as File).name).toBe('ticket.pdf')
    expect(form.get('trip_id')).toBe(TRIP)
  })
})

describe('ticket files', () => {
  it('shows a WebP ticket inline', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:webp', revokeObjectURL: () => undefined }))
    await setup('viewer', [booking('b1', { has_attachment: true })], { type: 'image/webp' })
    renderAt(`/trips/${TRIP}/bookings/b1`)
    expect(await screen.findByRole('img', { name: 'Ticket' }, { timeout: LAZY_CHUNK_TIMEOUT })).toHaveAttribute('src', 'blob:webp')
  })

  it.each([
    ['application/vnd.apple.pkpass', '.pkpass'],
    ['text/calendar', '.ics'],
  ])('offers a %s ticket as a download', async (type, ext) => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:file', revokeObjectURL: () => undefined }))
    await setup('viewer', [booking('b1', { has_attachment: true })], { type })
    renderAt(`/trips/${TRIP}/bookings/b1`)
    const link = await screen.findByRole('link', { name: 'Download' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(link).toHaveAttribute('href', 'blob:file')
    expect(link.getAttribute('download')!.endsWith(ext)).toBe(true)
  })

  it('offers a stored .pkpass as a download offline', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:pass', revokeObjectURL: () => undefined }))
    await setup('viewer', [booking('b1', { has_attachment: true })])
    await db.attachments.put({ booking_id: 'b1', trip_id: TRIP, version: 1, type: 'application/vnd.apple.pkpass', size: 4 })
    await db.attachment_files.put({ booking_id: 'b1', data: new Uint8Array([80, 75, 3, 4]).buffer })
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt(`/trips/${TRIP}/bookings/b1`)
    const link = await screen.findByRole('link', { name: 'Download' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(link).toHaveAttribute('href', 'blob:pass')
  })
})

describe('link to the import inbox', () => {
  // No AI key and no inbox address are mocked: only the inbox list is read.
  async function arrange(items: { id: string; status: string }[]) {
    await setup('editor', [booking('b1')])
    const inner = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/inbox/emails') return Promise.resolve(Response.json(items.map((i) => ({ ...i, drafts: [], kind: 'file', file_name: 'a.ics' }))))
      return inner(url, init)
    }))
  }

  it('links to the review screen with the trip as return target when items wait', async () => {
    await arrange([{ id: 'f1', status: 'needs_review' }, { id: 'f2', status: 'parsed' }, { id: 'f3', status: 'ignored' }])
    const router = renderAt(`/trips/${TRIP}/bookings`)
    const link = await screen.findByRole('link', { name: '2 bookings waiting for review' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await userEvent.click(link)
    await waitFor(() => expect(router.state.location.pathname).toBe('/inbox'))
    expect(await screen.findByRole('link', { name: 'Back to bookings' }, { timeout: LAZY_CHUNK_TIMEOUT })).toHaveAttribute('href', `/trips/${TRIP}/bookings`)
  })

  it('shows no link when nothing is waiting', async () => {
    await arrange([{ id: 'f3', status: 'ignored' }])
    renderAt(`/trips/${TRIP}/bookings`)
    await screen.findByText('Renfe', undefined, { timeout: LAZY_CHUNK_TIMEOUT })
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u]) => u === '/api/inbox/emails')).toBe(true))
    expect(screen.queryByRole('link', { name: /waiting for review/ })).toBeNull()
  })
})
