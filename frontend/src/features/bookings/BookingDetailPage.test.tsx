import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readDays, readLodgings } from '../trips/local'
import { createAppRouter } from '../../app/router'
import { db, RumboDb } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT, LOCAL_WRITE_TIMEOUT } from '../../test/waits'
// Tests with a scoped wait get a per-test budget of twice the largest wait (Vitest's default cap is 5 s), so the wait's own error surfaces.

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

const at = (d: number, h: number) => new Date(2026, 10, d, h).toISOString()

function booking(id: string, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, stop_id: null, type: 'train', provider: 'Renfe',
    confirmation_code: 'ABC123', starts_at: at(10, 8), ends_at: null, start_place_id: null, end_place_id: null,
    price_minor: 4550, currency: 'EUR', details: { seat: '12A' }, has_attachment: false, source: 'manual',
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
  }
}

async function renderDetail(row: Record<string, unknown>, opts: { role?: 'owner' | 'editor' | 'viewer'; start?: string | null; extra?: () => Promise<void>; offline?: boolean } = {}) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: opts.start === undefined ? '2026-11-10' : opts.start, end_date: '2026-11-12',
    travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role: opts.role ?? 'viewer' })
  await db.setMeta('userId', 'u1')
  await db.bookings.put(row as never)
  await opts.extra?.()
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return opts.offline ? Promise.reject(new TypeError('offline')) : Promise.resolve(Response.json(MEMBERS))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/bookings/${row.id}`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('booking detail travellers', () => {
  it('shows traveller names from the stored member list while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderDetail(booking('b-off', { traveller_ids: ['u2'] }), {
      offline: true,
      extra: () => db.setMeta(`members:${TRIP}`, MEMBERS),
    })
    expect(await screen.findByText('Bo', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows the traveller names of a booking', async () => {
    await renderDetail(booking('b-bo', { traveller_ids: ['u2'] }))
    expect(await screen.findByText('Bo', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByText('Everyone')).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows Everyone for a booking without travellers', async () => {
    await renderDetail(booking('b-all'))
    expect(await screen.findByText('Everyone', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows a count instead of Everyone when no traveller can be resolved', async () => {
    await renderDetail(booking('b-gone', { traveller_ids: ['u9'] }))
    expect(await screen.findByText('1 traveller', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByText('Everyone')).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('pluralises the count for several unresolved travellers', async () => {
    await renderDetail(booking('b-gone2', { traveller_ids: ['u8', 'u9'] }))
    expect(await screen.findByText('2 travellers', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByText('Everyone')).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('use as lodging', () => {
  const hotel = (over: Record<string, unknown> = {}) =>
    booking('b-hotel', {
      type: 'accommodation', provider: 'Hotel Alfama', start_place_id: 'p-h', starts_at: '2026-11-10T15:00:00Z', ends_at: '2026-11-12T10:00:00Z', ...over,
    })
  const seed = (lodging?: Record<string, unknown>) => async () => {
    for (const [i, id] of ['d1', 'd2', 'd3'].entries()) {
      await db.days.put({ id, version: 1, deleted_at: null, trip_id: TRIP, position: i, title: null, notes: null, overnight_stop_id: null, lodging_id: null, ...(lodging && id !== 'd3' ? { lodging_id: 'L1' } : {}) } as never)
    }
    await db.places.put({ id: 'p-h', version: 1, deleted_at: null, name: 'Hotel Alfama', longitude: 1, latitude: 2, address: null, country_code: 'PT', timezone: 'UTC', category: 'hotel' } as never)
    await db.places.put({ id: 'p-old', version: 1, deleted_at: null, name: 'Old Hotel', longitude: 1, latitude: 2, address: null, country_code: 'PT', timezone: null, category: 'hotel' } as never)
    if (lodging) await db.lodgings.put({ id: 'L1', version: 1, deleted_at: null, trip_id: TRIP, place_id: 'p-old', booking_id: null, notes: null, ...lodging } as never)
  }
  const button = () => screen.findByRole('button', { name: /^(?:Use as lodging|Update lodging)$/ }, { timeout: LAZY_CHUNK_TIMEOUT })
  const named = (name: string) => screen.findByRole('button', { name }, { timeout: LAZY_CHUNK_TIMEOUT })

  it('creates a lodging for the nights between check-in and check-out', async () => {
    await renderDetail(hotel(), { role: 'owner', extra: seed() })
    await userEvent.click(await named('Use as lodging'))
    await waitFor(async () => expect((await readLodgings(db, TRIP))[0]?.days.map((d) => d.id)).toEqual(['d1', 'd2']), { timeout: LOCAL_WRITE_TIMEOUT })
    expect((await readLodgings(db, TRIP))[0].booking_id).toBe('b-hotel')
    expect(await screen.findByRole('status', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('2 nights set as place to sleep.')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('updates the linked lodging instead of adding another', async () => {
    await renderDetail(hotel({ ends_at: '2026-11-11T10:00:00Z' }), { role: 'owner', extra: seed({ booking_id: 'b-hotel' }) })
    await userEvent.click(await named('Update lodging'))
    await waitFor(async () => expect((await readDays(db, TRIP)).map((d) => d.lodging_id ?? null)).toEqual(['L1', null, null]), { timeout: LOCAL_WRITE_TIMEOUT })
    const all = await readLodgings(db, TRIP)
    expect(all.map((l) => [l.id, l.place.name])).toEqual([['L1', 'Hotel Alfama']])
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('asks before taking nights from another lodging', async () => {
    await renderDetail(hotel(), { role: 'owner', extra: seed({}) })
    await userEvent.click(await named('Use as lodging'))
    expect(await screen.findByRole('alertdialog', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('Old Hotel')
    expect((await readLodgings(db, TRIP))[0].place.name).toBe('Old Hotel')
    await userEvent.click(screen.getByRole('button', { name: 'Move nights' }))
    await waitFor(async () => expect((await readLodgings(db, TRIP)).map((l) => l.place.name)).toEqual(['Hotel Alfama']), { timeout: LOCAL_WRITE_TIMEOUT })
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('only takes the days inside the trip when the booking reaches past it', async () => {
    await renderDetail(hotel({ starts_at: '2026-11-11T15:00:00Z', ends_at: '2026-11-20T10:00:00Z' }), { role: 'owner', extra: seed() })
    await userEvent.click(await button())
    await waitFor(async () => expect((await readLodgings(db, TRIP))[0]?.days.map((d) => d.id)).toEqual(['d2', 'd3']), { timeout: LOCAL_WRITE_TIMEOUT })
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('is hidden without a trip start date', async () => {
    await renderDetail(hotel(), { role: 'owner', start: null, extra: seed() })
    await screen.findByRole('heading', { name: 'Hotel Alfama' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('button', { name: /lodging/ })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('is hidden for other booking types, viewers and bookings without a start place', async () => {
    await renderDetail(hotel({ type: 'train' }), { role: 'owner', extra: seed() })
    await screen.findByRole('heading', { name: 'Hotel Alfama' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('button', { name: /lodging/ })).not.toBeInTheDocument()
    cleanup()
    await renderDetail(hotel({ start_place_id: null }), { role: 'owner', extra: seed() })
    await screen.findByRole('heading', { name: 'Hotel Alfama' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('button', { name: /lodging/ })).not.toBeInTheDocument()
    cleanup()
    await renderDetail(hotel(), { role: 'viewer', extra: seed() })
    await screen.findByText('Confirmation code', {}, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('button', { name: /lodging/ })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('add as expense', () => {
  const addButton = () => screen.findByRole('button', { name: 'Add as expense' }, { timeout: LAZY_CHUNK_TIMEOUT })
  const queued = () => db.expenses.toArray()

  it('queues one expense linked to the booking offline and turns into In budget', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderDetail(booking('b-exp'), { role: 'owner', offline: true, extra: () => db.setMeta(`members:${TRIP}`, MEMBERS) })
    await userEvent.click(await addButton())
    expect(await screen.findByRole('link', { name: 'In budget' }, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveAttribute('href', `/trips/${TRIP}/budget`)
    expect(screen.queryByRole('button', { name: 'Add as expense' })).not.toBeInTheDocument()
    const entry = (await db.outbox.toArray()).find((e) => e.table === 'expenses')
    expect(entry?.data).toMatchObject({
      trip_id: TRIP, booking_id: 'b-exp', paid_by_user_id: 'u1', category: 'transport', amount_minor: 4550, currency: 'EUR', note: 'Renfe', split_method: 'equal', shares: [],
    })
    expect(await queued()).toHaveLength(1)
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('creates a single expense on a double tap', async () => {
    await renderDetail(booking('b-dbl'), { role: 'owner' })
    const button = await addButton()
    await userEvent.dblClick(button)
    await screen.findByRole('link', { name: 'In budget' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(await queued()).toHaveLength(1)
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('splits among the travellers of the booking', async () => {
    await renderDetail(booking('b-trav', { traveller_ids: ['u2'] }), { role: 'owner' })
    await userEvent.click(await addButton())
    await screen.findByRole('link', { name: 'In budget' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect((await db.outbox.toArray())[0].data).toMatchObject({ shares: [{ user_id: 'u2' }] })
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('splits among the people joining the booking date without travellers', async () => {
    await renderDetail(booking('b-day'), {
      role: 'owner',
      extra: async () => {
        await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null, lodging_id: null } as never)
        await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u2' } as never)
      },
    })
    await userEvent.click(await addButton())
    await screen.findByRole('link', { name: 'In budget' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect((await db.outbox.toArray())[0].data).toMatchObject({ shares: [{ user_id: 'u1' }] })
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows In budget instead of the button when a live expense exists, and the button again after it is deleted', async () => {
    const exp = { id: 'e1', version: 2, deleted_at: null, trip_id: TRIP, booking_id: 'b-has', amount_minor: 1, currency: 'EUR', spent_on: '2026-11-10' }
    await renderDetail(booking('b-has'), { role: 'owner', extra: () => db.expenses.put(exp as never).then(() => undefined) })
    expect(await screen.findByRole('link', { name: 'In budget' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add as expense' })).not.toBeInTheDocument()
    cleanup()
    await renderDetail(booking('b-has'), { role: 'owner', extra: () => db.expenses.put({ ...exp, deleted_at: 'x' } as never).then(() => undefined) })
    expect(await addButton()).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows no button without a price or for viewers', async () => {
    await renderDetail(booking('b-free', { price_minor: null, currency: null }), { role: 'owner' })
    await screen.findByText('Confirmation code', {}, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('button', { name: 'Add as expense' })).not.toBeInTheDocument()
    cleanup()
    await renderDetail(booking('b-view'), { role: 'viewer' })
    await screen.findByText('Confirmation code', {}, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.queryByRole('button', { name: 'Add as expense' })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('ticket version', () => {
  const store = (version: number) => async () => {
    await db.attachments.put({ booking_id: 'b-tk', trip_id: TRIP, version, type: 'image/png', size: 3 } as never)
    await db.attachment_files.put({ booking_id: 'b-tk', data: new Uint8Array([1, 2, 3]).buffer } as never)
  }
  const ticketCalls = () => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) => String(u).endsWith('/attachment'))
  beforeEach(() => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:ticket'), revokeObjectURL: vi.fn() }))
  })
  it('shows the stored ticket without a request when its version matches attachment_version (version 5, attachment_version 2)', async () => {
    await renderDetail(booking('b-tk', { has_attachment: true, version: 5, attachment_version: 2 }), { extra: store(2) })
    expect(await screen.findByRole('img', { name: 'Ticket' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(ticketCalls()).toHaveLength(0)
  }, LAZY_CHUNK_TIMEOUT * 2)
  it('fetches the ticket again when attachment_version is newer than the stored file', async () => {
    await renderDetail(booking('b-tk', { has_attachment: true, version: 5, attachment_version: 3 }), { extra: store(2) })
    await waitFor(() => expect(ticketCalls()).toHaveLength(1), { timeout: LAZY_CHUNK_TIMEOUT })
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('the ticket file input', () => {
  it('offers every type the server stores and uploads a .pkpass', async () => {
    const row = booking('b-pass', { has_attachment: false })
    await renderDetail(row, { role: 'owner' })
    const uploaded = vi.fn(async () => Response.json({ ...row, version: 2, has_attachment: true }))
    const fallback = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (url.endsWith('/attachment') ? uploaded() : fallback(url, init))))
    const user = userEvent.setup()
    const input = await screen.findByLabelText('Ticket file', {}, { timeout: LAZY_CHUNK_TIMEOUT })
    const accept = input.getAttribute('accept') ?? ''
    for (const type of ['.pkpass', '.ics', '.webp', 'application/pdf', 'image/png', 'image/jpeg']) expect(accept).toContain(type)
    await user.upload(input, new File(['x'], 'boarding.pkpass', { type: '' }))
    await waitFor(() => expect(uploaded).toHaveBeenCalled(), { timeout: LOCAL_WRITE_TIMEOUT })
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('a booking answer that arrives after a wipe in another tab', () => {
  it('is not stored and shows no error', async () => {
    const row = booking('b-late', { has_attachment: false })
    await renderDetail(row, { role: 'owner' })
    let answer!: (r: Response) => void
    const uploaded = vi.fn(() => new Promise<Response>((r) => (answer = r)))
    const fallback = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (url.endsWith('/attachment') ? uploaded() : fallback(url, init))))
    const user = userEvent.setup()
    const input = await screen.findByLabelText('Ticket file', {}, { timeout: LAZY_CHUNK_TIMEOUT })
    await user.upload(input, new File(['x'], 'ticket.pdf', { type: 'application/pdf' }))
    await waitFor(() => expect(uploaded).toHaveBeenCalled(), { timeout: LOCAL_WRITE_TIMEOUT })

    // Signed out and in again elsewhere: the store is new, this tab's answer belongs to the old one.
    const other = new RumboDb()
    const trips = await db.trips.toArray()
    await other.transaction('rw', other.tables, async () => {
      await other.clearAll()
      await other.setMeta('userId', 'u1')
      await other.trips.bulkPut(trips)
      await other.memberships.put({ trip_id: TRIP, role: 'owner' })
      await other.bookings.put(row as never)
    })
    answer(Response.json({ ...row, version: 2, has_attachment: false, provider: 'Old answer' }))

    await waitFor(() => expect(screen.getByLabelText('Ticket file')).toBeEnabled(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect((await db.bookings.get('b-late'))?.version).toBe(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    other.close()
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('editing a booking', () => {
  const openEdit = async () => userEvent.click(await screen.findByRole('button', { name: 'Edit' }, { timeout: LAZY_CHUNK_TIMEOUT }))
  const save = () => userEvent.click(screen.getByRole('button', { name: 'Save booking' }))

  it('queues only the changed columns and keeps a code pulled while the form was open', async () => {
    await renderDetail(booking('b-ed', { confirmation_code: null }), { role: 'owner' })
    await openEdit()
    await db.bookings.update('b-ed', { confirmation_code: 'BEN42', version: 2 })
    const price = await screen.findByLabelText('Price')
    await userEvent.clear(price)
    await userEvent.type(price, '50')
    await save()
    await waitFor(async () => expect(await db.outbox.toArray()).toHaveLength(1), { timeout: LOCAL_WRITE_TIMEOUT })
    const entry = (await db.outbox.toArray())[0]
    expect(entry.data).toEqual({ price_minor: 5000 })
    expect((await db.bookings.get('b-ed'))?.confirmation_code).toBe('BEN42')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('keeps the form open with an alert when the local store rejects the write', async () => {
    await renderDetail(booking('b-full', { confirmation_code: null }), { role: 'owner' })
    await openEdit()
    const price = await screen.findByLabelText('Price')
    await userEvent.clear(price)
    await userEvent.type(price, '50')
    vi.spyOn(db.outbox, 'get').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    await save()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save on this device')
    expect(screen.getByRole('button', { name: 'Save booking' })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('queues nothing when saved without changes', async () => {
    await renderDetail(booking('b-same'), { role: 'owner' })
    await openEdit()
    await save()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save booking' })).not.toBeInTheDocument(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(await db.outbox.toArray()).toHaveLength(0)
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('removing the ticket file', () => {
  const setupTicket = async () => {
    const row = booking('b-rm', { has_attachment: true, attachment_version: 1 })
    await renderDetail(row, {
      role: 'owner',
      extra: async () => {
        await db.attachments.put({ booking_id: 'b-rm', trip_id: TRIP, version: 1, type: 'image/png', size: 3 } as never)
        await db.attachment_files.put({ booking_id: 'b-rm', data: new Uint8Array([1, 2, 3]).buffer } as never)
      },
    })
    const deleted = vi.fn(async () => Response.json({ ...row, version: 2, has_attachment: false }))
    const fallback = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (init?.method === 'DELETE' && url.endsWith('/attachment') ? deleted() : fallback(url, init))))
    return deleted
  }
  beforeEach(() => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:ticket'), revokeObjectURL: vi.fn() }))
  })

  it('asks first and deletes nothing when cancelled', async () => {
    const deleted = await setupTicket()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Remove ticket' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('Remove the ticket file?')
    expect(deleted).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(deleted).not.toHaveBeenCalled()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('deletes the file after confirming', async () => {
    const deleted = await setupTicket()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Remove ticket' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove ticket' }))
    await waitFor(() => expect(deleted).toHaveBeenCalledTimes(1), { timeout: LOCAL_WRITE_TIMEOUT })
  }, LAZY_CHUNK_TIMEOUT * 2)
})
