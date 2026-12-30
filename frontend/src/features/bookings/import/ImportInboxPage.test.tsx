import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../../app/router'
import { db } from '../../../shared/offline/db'
import { syncEngine } from '../../../shared/offline/instance'
import { DESKTOP_QUERY } from '../../../shared/styles/layout'
import { setInboxFocus } from './api'

const TRIP_A = '11111111-1111-4111-8111-111111111111'
const TRIP_B = '22222222-2222-4222-8222-222222222222'
const TRIP_V = '33333333-3333-4333-8333-333333333333'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }

function draft(index: number, over: Record<string, unknown> = {}) {
  return {
    index, type: 'train', provider: 'Renfe', confirmation_code: 'ABC123', starts_at: '2026-11-10T08:00:00Z',
    ends_at: null, start_location: 'Madrid', end_location: 'Sevilla', start_place_id: null, end_place_id: null,
    price_minor: 4550, currency: 'EUR', details: { seat: '12A' }, trip_id: TRIP_A, notes: [],
    confirmed_booking_id: null, dismissed: false, ...over,
  }
}

function email(id: string, over: Record<string, unknown> = {}) {
  return {
    id, received_at: '2026-11-09T10:00:00Z', subject: `Mail ${id}`, sender: 'noreply@renfe.example',
    status: 'needs_review', error: null, drafts: [draft(0)], raw_available: true, ...over,
  }
}

interface Call { method: string; url: string; body?: unknown }

async function setup(emails: Record<string, unknown>[], respond?: (call: Call) => Response | undefined) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  const base = { version: 1, deleted_at: null, start_date: null, end_date: null, travel_style: 'road_trip', created_at: 'x', updated_at: 'x' }
  await db.trips.bulkPut([
    { ...base, id: TRIP_A, title: 'Lofoten' },
    { ...base, id: TRIP_B, title: 'Portugal' },
    { ...base, id: TRIP_V, title: 'Viewer trip' },
  ] as never)
  await db.memberships.bulkPut([
    { trip_id: TRIP_A, role: 'owner' },
    { trip_id: TRIP_B, role: 'editor' },
    { trip_id: TRIP_V, role: 'viewer' },
  ])
  const calls: Call[] = []
  vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    const call = { method, url, body: init?.body ? JSON.parse(init.body as string) : undefined }
    calls.push(call)
    const custom = respond?.(call)
    if (custom) return Promise.resolve(custom)
    if (method === 'GET' && url === '/api/inbox/emails') return Promise.resolve(Response.json(emails))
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
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('import inbox list', () => {
  it('shows pending, review, failed and empty states', async () => {
    await setup([
      email('e1', { status: 'pending', drafts: [] }),
      email('e2'),
      email('e3', { status: 'failed', error: 'mail_too_large', drafts: [] }),
    ])
    renderAt('/inbox')
    expect(await screen.findByText('Reading…')).toBeInTheDocument()
    expect(screen.getByText(/Mail e2/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add 1 train' })).toBeInTheDocument()
    expect(screen.getByText('This email is too large to read.')).toBeInTheDocument()
  })

  it('shows an empty message', async () => {
    await setup([])
    renderAt('/inbox')
    expect(await screen.findByText(/Nothing to review/)).toBeInTheDocument()
  })

  it('says that files and forwarded emails both land here in the empty message', async () => {
    await setup([])
    renderAt('/inbox')
    const text = await screen.findByText(/Nothing to review/)
    expect(text).toHaveTextContent('Forward a booking email')
    expect(text).toHaveTextContent('PDF')
    expect(text).toHaveTextContent('Bookings page')
  })

  it('announces the pending read as a live status', async () => {
    await setup([email('e1', { status: 'pending', drafts: [] })])
    renderAt('/inbox')
    expect(await screen.findByText('Reading…')).toHaveAttribute('role', 'status')
  })

  it('links to AI settings for ai_key_required and offers retry only with raw mail', async () => {
    const { calls } = await setup(
      [
        email('e1', { status: 'failed', error: 'ai_key_required', drafts: [] }),
        email('e2', { status: 'failed', error: 'mail_unreadable', drafts: [], raw_available: false }),
      ],
      (c) => (c.url === '/api/inbox/emails/e1/retry' ? Response.json(email('e1', { status: 'pending', drafts: [] })) : undefined),
    )
    renderAt('/inbox')
    expect(await screen.findByText('Add your AI key to read booking emails.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'AI settings' })).toHaveAttribute('href', '/settings/ai')
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(calls.some((c) => c.url === '/api/inbox/emails/e1/retry' && c.method === 'POST')).toBe(true))
  })

  it('shows an offline hint', async () => {
    await setup([])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt('/inbox')
    expect(await screen.findByText(/needs a connection/i)).toBeInTheDocument()
  })
})

describe('draft review', () => {
  it('prefills the matched trip, lists only writable trips and confirms edited fields', async () => {
    const { calls } = await setup([email('e1')], (c) =>
      c.url === '/api/inbox/emails/e1/drafts/0/confirm' ? Response.json({ id: 'b1' }, { status: 201 }) : undefined,
    )
    renderAt('/inbox')
    const trip = await screen.findByLabelText('Add to trip')
    expect(trip).toHaveValue(TRIP_A)
    expect(within(trip).queryByRole('option', { name: 'Viewer trip' })).toBeNull()
    await userEvent.selectOptions(trip, TRIP_B)
    await userEvent.click(screen.getByRole('button', { name: 'Edit Train' }))
    const seat = screen.getByLabelText('Seat')
    await userEvent.clear(seat)
    await userEvent.type(seat, '14C')
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    const call = calls.find((c) => c.url.endsWith('/drafts/0/confirm'))!
    expect(call.method).toBe('POST')
    const body = call.body as { trip_id: string; booking: Record<string, unknown> }
    expect(body.trip_id).toBe(TRIP_B)
    expect(body.booking).toMatchObject({ type: 'train', provider: 'Renfe', confirmation_code: 'ABC123', price_minor: 4550, currency: 'EUR', details: { seat: '14C' } })
    await waitFor(() => expect(syncEngine.syncNow).toHaveBeenCalled())
  })

  it('pins the confirm payload of an untouched transport draft', async () => {
    const { calls } = await setup(
      [
        email('e1', {
          drafts: [
            draft(0, {
              type: 'flight', provider: 'Turkish Airlines', confirmation_code: 'T7QK2M',
              // times without an offset: read as device-local wall clock, sent as instants
              starts_at: '2026-11-10T09:15:00', ends_at: '2026-11-10T14:40:00',
              start_location: 'Hamburg HAM', end_location: 'Istanbul IST', start_place_id: 'p-ham', end_place_id: 'p-ist',
              start_place: { id: 'p-ham', name: 'Hamburg', timezone: 'Europe/Berlin' },
              end_place: { id: 'p-ist', name: 'Istanbul', timezone: 'Europe/Istanbul' },
              price_minor: 118460, currency: 'EUR', details: { flight_number: 'TK 1662', seat: '14C', note: 'Meal' },
            }),
          ],
        }),
      ],
      (c) => (c.url.endsWith('/drafts/0/confirm') ? Response.json({ id: 'b1' }, { status: 201 }) : undefined),
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 flight' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      trip_id: TRIP_A,
      booking: {
        type: 'flight', stop_id: null, provider: 'Turkish Airlines', confirmation_code: 'T7QK2M',
        starts_at: new Date('2026-11-10T09:15:00').toISOString(), ends_at: new Date('2026-11-10T14:40:00').toISOString(),
        price_minor: 118460, currency: 'EUR', details: { flight_number: 'TK 1662', seat: '14C', note: 'Meal' },
        timezone: 'Europe/Berlin', start_place_id: 'p-ham', end_place_id: 'p-ist',
      },
    })
  })

  it('requires a trip when none matched', async () => {
    const { calls } = await setup([email('e1', { drafts: [draft(0, { trip_id: null })] })])
    renderAt('/inbox')
    expect(await screen.findByLabelText('Add to trip')).toHaveValue('')
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a trip')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('shows 409 and 422 errors', async () => {
    let status = 409
    await setup([email('e1')], (c) =>
      c.method === 'POST'
        ? Response.json(status === 409 ? { code: 'CONFLICT', message: 'x' } : { code: 'VALIDATION_ERROR', message: 'Price must be positive' }, { status })
        : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('already been handled')
    status = 422
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Price must be positive'))
  })

  it('shows the server text for a 413 and a 503, never the network text', async () => {
    let status = 413
    await setup([email('e1')], (c) =>
      c.method === 'POST'
        ? Response.json(
            status === 413
              ? { code: 'storage_quota_exceeded', message: 'Quota full' }
              : { code: 'storage_unavailable', message: 'Storage is unavailable right now' },
            { status },
          )
        : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Your storage is full'))
    expect(screen.queryByText(/Could not reach the server/)).not.toBeInTheDocument()
    status = 503
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Storage is unavailable right now'))
    expect(screen.queryByText(/Could not reach the server/)).not.toBeInTheDocument()
  })

  it('shows a generic text, not the body, for a proxy HTML 502', async () => {
    await setup([email('e1')], (c) =>
      c.method === 'POST'
        ? new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })
        : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByRole('alert')).toHaveTextContent('The request failed.')
    expect(screen.getByRole('alert')).not.toHaveTextContent('<html>')
    expect(screen.queryByText(/Could not reach the server/)).not.toBeInTheDocument()
  })

  it('shows the network text when the request itself fails', async () => {
    await setup([email('e1')], (c) => {
      if (c.method === 'POST') throw new TypeError('Failed to fetch')
      return undefined
    })
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the server')
  })

  it('sends one confirm request when Confirm is double-tapped', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { calls } = await setup([email('e1')], (c) =>
      c.url === '/api/inbox/emails/e1/drafts/0/confirm'
        ? new Response(
            new ReadableStream({
              async start(controller) {
                await gate // keep the request pending while the second tap lands
                controller.enqueue(new TextEncoder().encode(JSON.stringify({ id: 'b1' })))
                controller.close()
              },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        : undefined,
    )
    renderAt('/inbox')
    const confirm = await screen.findByRole('button', { name: 'Add 1 train' })
    await userEvent.dblClick(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/drafts/0/confirm'))).toHaveLength(1)
    release()
  })

  it('disables Confirm offline', async () => {
    await setup([email('e1')])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt('/inbox')
    expect(await screen.findByRole('button', { name: 'Add 1 train' })).toBeDisabled()
  })

  it('shows a 403 on confirm as a permission message', async () => {
    await setup([email('e1')], (c) =>
      c.method === 'POST' ? Response.json({ code: 'FORBIDDEN', message: 'no' }, { status: 403 }) : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('You can only add bookings to trips you can edit.')
  })

  it('shows a 404 on confirm as a missing email or trip', async () => {
    await setup([email('e1')], (c) =>
      c.method === 'POST' ? Response.json({ code: 'NOT_FOUND', message: 'no' }, { status: 404 }) : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This email or trip no longer exists.')
  })

  it('renders subject and extracted notes as plain text, never markup', async () => {
    await setup([
      email('e1', {
        subject: '<b>Bold</b> ticket',
        drafts: [draft(0, { notes: ['<img src="x" alt="note">'] })],
      }),
    ])
    renderAt('/inbox')
    expect(await screen.findByText(/<b>Bold<\/b> ticket/)).toBeInTheDocument()
    expect(screen.getByText('<img src="x" alt="note">')).toBeInTheDocument()
    expect(document.querySelector('b')).toBeNull()
    expect(document.querySelector('img')).toBeNull()
  })

  it('renders a coded note as text, an unknown code as a generic note and a legacy note as is', async () => {
    await setup([
      email('e1', {
        drafts: [
          draft(0, {
            notes: ['Bring passport'],
            note_codes: [
              { code: 'time_assumed_utc', params: { field: 'starts_at' } },
              { code: 'brand_new_code', params: {} },
            ],
          }),
        ],
      }),
    ])
    renderAt('/inbox')
    expect(await screen.findByText('The start time had no time zone. It is shown as stated in the booking: check the place or time zone.')).toBeInTheDocument()
    expect(screen.getByText('There is a note about this booking that this version cannot show.')).toBeInTheDocument()
    expect(screen.getByText('Bring passport')).toBeInTheDocument()
    expect(screen.queryByText(/brand_new_code|time_assumed_utc/)).toBeNull()
  })

  it('shows a generic note when a coded note lacks a known field', async () => {
    await setup([
      email('e1', {
        drafts: [
          draft(0, {
            note_codes: [{ code: 'time_assumed_utc', params: {} }, { code: 'time_zone_unknown', params: { field: 'x' } }],
          }),
        ],
      }),
    ])
    renderAt('/inbox')
    expect(await screen.findAllByText('There is a note about this booking that this version cannot show.')).toHaveLength(2)
  })

  it('renders repeated notes without duplicate-key warnings', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await setup([email('e1', { drafts: [draft(0, { notes: ['Bring passport', 'Bring passport'] })] })])
    renderAt('/inbox')
    expect(await screen.findAllByText('Bring passport')).toHaveLength(2)
    expect(errors.mock.calls.some((args) => String(args[0]).includes('same key'))).toBe(false)
  })

  it('says which draft details are not saved for the chosen type', async () => {
    await setup([email('e1', { drafts: [draft(0, { details: { seat: '12A', gate: 'B3' } })] })])
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Train' }))
    expect(await screen.findByText('Not saved with this booking: gate')).toBeInTheDocument()
    expect(screen.queryByText(/Not saved with this booking:.*seat/)).toBeNull()
  })

  it('leaves unticked bookings out and ignores an email', async () => {
    const hotel = (index: number, provider: string) => draft(index, { type: 'accommodation', details: {}, provider })
    const { calls } = await setup([email('e1', { drafts: [hotel(0, 'Renfe'), hotel(1, 'Iryo')] }), email('e2')], (c) =>
      c.method === 'POST' ? Response.json(email('e1', { status: 'ignored', drafts: [] })) : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Add Renfe' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Add Iryo' }))
    expect(screen.getByRole('button', { name: 'Add bookings' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    await userEvent.click(screen.getAllByRole('button', { name: 'Ignore email' })[1])
    await waitFor(() => expect(calls.some((c) => c.url === '/api/inbox/emails/e2/ignore')).toBe(true))
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  })
})

function fileItem(id: string, over: Record<string, unknown> = {}) {
  return email(id, { kind: 'file', file_name: 'ticket.pdf', subject: '', sender: '', ...over })
}

describe('file imports', () => {
  it('shows the file name and an Imported file label instead of sender and subject', async () => {
    await setup([fileItem('f1', { drafts: [draft(0), draft(1, { provider: 'Iryo' })] })])
    renderAt('/inbox')
    expect(await screen.findByRole('heading', { name: 'Madrid to Sevilla' })).toBeInTheDocument()
    expect(screen.getByText(/ticket\.pdf/)).toBeInTheDocument()
    expect(screen.queryByText(/noreply@renfe\.example/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add 2 trains' })).toBeInTheDocument()
  })

  it('adds the ticked booking of a file and the list refreshes', async () => {
    let confirmed = false
    const { calls } = await setup([], (c) => {
      if (c.url === '/api/inbox/emails/f1/drafts/0/confirm') {
        confirmed = true
        return Response.json({ id: 'b1', trip_id: TRIP_A }, { status: 201 })
      }
      if (c.method === 'GET' && c.url === '/api/inbox/emails')
        return Response.json([fileItem('f1', { drafts: [draft(0, { type: 'activity', details: {}, confirmed_booking_id: confirmed ? 'b1' : null }), draft(1, { type: 'activity', details: {}, provider: 'Iryo' })] })])
      return undefined
    })
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Add Iryo' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add activity' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(await screen.findByText('1 booking added to Lofoten')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Add Renfe' })).toBeNull())
    expect(screen.getByRole('checkbox', { name: 'Add Iryo' })).not.toBeChecked()
  })

  it('polls while an item is pending and stops once it needs review', async () => {
    let n = 0
    const { calls } = await setup([], (c) => {
      if (c.method === 'GET' && c.url === '/api/inbox/emails') {
        n += 1
        return Response.json([n < 2 ? fileItem('f1', { status: 'pending', drafts: [] }) : fileItem('f1')])
      }
      return undefined
    })
    renderAt('/inbox')
    expect(await screen.findByText('Reading…')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Add 1 train' }, { timeout: 8000 })).toBeInTheDocument()
    const listCalls = () => calls.filter((c) => c.url === '/api/inbox/emails').length
    const settled = listCalls()
    await new Promise((r) => setTimeout(r, 2600))
    expect(listCalls()).toBe(settled)
  }, 15000)

  it('says the model cannot read images', async () => {
    await setup([fileItem('f1', { status: 'failed', error: 'image_input_unsupported', drafts: [] })])
    renderAt('/inbox')
    expect(await screen.findByText("Your model can't read images.")).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'AI settings' })).toBeInTheDocument()
  })

  it('says a file could not be read', async () => {
    await setup([fileItem('f1', { status: 'failed', error: 'file_unreadable', drafts: [] })])
    renderAt('/inbox')
    expect(await screen.findByText('We could not read this file.')).toBeInTheDocument()
  })

  it('says no booking was found in a file and offers no retry', async () => {
    await setup([fileItem('f1', { status: 'failed', error: 'no_booking_found', raw_available: true, drafts: [] })])
    renderAt('/inbox')
    expect(await screen.findByText('No booking found in this file.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('offers no retry for an unreadable file', async () => {
    await setup([fileItem('f1', { status: 'failed', error: 'file_unreadable', raw_available: true, drafts: [] })])
    renderAt('/inbox')
    await screen.findByText('We could not read this file.')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it.each(['file_unreadable', 'no_booking_found'])('offers Ignore file for a failed file with no retry (%s)', async (error) => {
    const { calls } = await setup([fileItem('f1', { status: 'failed', error, raw_available: true, drafts: [] })], (c) =>
      c.method === 'POST' ? Response.json(fileItem('f1', { status: 'ignored', drafts: [] })) : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Ignore file' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url === '/api/inbox/emails/f1/ignore')).toBe(true))
  })

  it('links back to the bookings of the trip the import started from', async () => {
    await setup([])
    setInboxFocus('f1', TRIP_A)
    renderAt('/inbox')
    expect(await screen.findByRole('link', { name: 'Back to bookings' })).toHaveAttribute('href', `/trips/${TRIP_A}/bookings`)
    expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull()
  })

  it('links back to the settings without a trip', async () => {
    await setup([])
    renderAt('/inbox')
    expect(await screen.findByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings')
    expect(screen.queryByRole('link', { name: 'Back to bookings' })).toBeNull()
  })

  it('still offers retry for a file that failed on a provider error', async () => {
    await setup([fileItem('f1', { status: 'failed', error: 'ai_provider_error', raw_available: true, drafts: [] })])
    renderAt('/inbox')
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

describe('file wording', () => {
  it.each([
    ['extraction_invalid_output', 'The AI answer could not be understood.'],
    ['extraction_failed', 'Something went wrong while reading this file.'],
    ['ai_key_required', 'Add your AI key to read booking files.'],
    ['mystery', 'This file could not be read.'],
  ])('uses file wording for a failed file with %s', async (error, text) => {
    await setup([fileItem('f1', { status: 'failed', error, drafts: [] })])
    renderAt('/inbox')
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.queryByText(/email/i)).toBeNull()
  })

  it('shows Imported file once when the file has no name', async () => {
    await setup([fileItem('f1', { file_name: null })])
    renderAt('/inbox')
    await screen.findByRole('heading', { name: 'Madrid to Sevilla' })
    expect(screen.getAllByText(/Imported file/)).toHaveLength(1)
  })
})

describe('original not attached notice', () => {
  const confirmUrl = '/api/inbox/emails/e1/drafts/0/confirm'
  const booking = { id: 'b1', trip_id: TRIP_A, version: 1 }
  const notice = "Booking saved. The original file couldn't be attached."

  it('shows a notice with a link to the booking when the original could not be attached, and keeps it after the refetch', async () => {
    let confirmed = false
    await setup([], (c) => {
      if (c.url === confirmUrl) {
        confirmed = true
        return Response.json({ ...booking, original_missing: true }, { status: 201 })
      }
      if (c.method === 'GET' && c.url === '/api/inbox/emails') {
        return Response.json([email('e1', { drafts: [draft(0, confirmed ? { confirmed_booking_id: 'b1' } : {}), draft(1)] })])
      }
      return undefined
    })
    renderAt('/inbox')
    await userEvent.click((await screen.findAllByRole('checkbox'))[1])
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByText('1 train added to Lofoten')).toBeInTheDocument()
    expect(await screen.findByText(notice)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open booking' })).toHaveAttribute('href', `/trips/${TRIP_A}/bookings/b1`)
  })

  it('keeps the notice when the confirmed email leaves the list', async () => {
    let confirmed = false
    await setup([], (c) => {
      if (c.url === confirmUrl) {
        confirmed = true
        return Response.json({ ...booking, original_missing: true }, { status: 201 })
      }
      if (c.method === 'GET' && c.url === '/api/inbox/emails') return Response.json(confirmed ? [] : [email('e1')])
      return undefined
    })
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByText(notice)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open booking' })).toBeInTheDocument()
  })

  it('shows no notice when the original is attached', async () => {
    let confirmed = false
    await setup([], (c) => {
      if (c.url === confirmUrl) {
        confirmed = true
        return Response.json({ ...booking, original_missing: false }, { status: 201 })
      }
      if (c.method === 'GET' && c.url === '/api/inbox/emails') {
        return Response.json([email('e1', { drafts: [draft(0, confirmed ? { confirmed_booking_id: 'b1' } : {}), draft(1)] })])
      }
      return undefined
    })
    renderAt('/inbox')
    await userEvent.click((await screen.findAllByRole('checkbox'))[1])
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByText('1 train added to Lofoten')).toBeInTheDocument()
    expect(screen.queryByText(notice)).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open booking' })).toBeNull()
  })
})

describe('places and zone in the review (rumbo-eep.5)', () => {
  const PLACE = (id: string, name: string, timezone: string) => ({ id, name, timezone })
  const SEVILLA = { id: 'p-new', name: 'Sevilla Santa Justa', longitude: -5.9, latitude: 37.4, country_code: 'ES', timezone: 'Europe/Madrid', address: 'Sevilla', kind: 'station' }
  const confirmBody = (calls: Call[]) => (calls.find((c) => c.url.endsWith('/drafts/0/confirm'))!.body as { booking: Record<string, unknown> }).booking
  const confirmed = (c: Call) => (c.url.endsWith('/drafts/0/confirm') ? Response.json({ id: 'b1' }, { status: 201 }) : undefined)

  it('shows the resolved place names and sends the draft place ids when nothing was touched', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { start_place_id: 'p-mad', end_place_id: 'p-sev', start_place: PLACE('p-mad', 'Madrid Atocha', 'Europe/Madrid'), end_place: PLACE('p-sev', 'Sevilla Santa Justa', 'Europe/Madrid'), timezone: 'Europe/Madrid' })] })],
      confirmed,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Train' }))
    expect(await screen.findByRole('group', { name: 'From' })).toHaveTextContent('Madrid Atocha')
    expect(screen.getByRole('group', { name: 'To' })).toHaveTextContent('Sevilla Santa Justa')
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ start_place_id: 'p-mad', end_place_id: 'p-sev', timezone: 'Europe/Madrid' })
  })

  it('sends the picked place instead of the extracted one', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { start_place_id: 'p-mad', end_place_id: 'p-sev', start_place: PLACE('p-mad', 'Madrid Atocha', 'Europe/Madrid'), end_place: PLACE('p-sev', 'Sevilla Santa Justa', 'Europe/Madrid') })] })],
      (c) => (c.url.startsWith('/api/places/search') ? Response.json([SEVILLA]) : confirmed(c)),
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Train' }))
    await screen.findByRole('group', { name: 'To' })
    await userEvent.click(screen.getByRole('button', { name: 'Change To' }))
    await userEvent.type(screen.getByLabelText('To'), 'Sevilla')
    await userEvent.click(await screen.findByRole('button', { name: /Sevilla Santa Justa/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ start_place_id: 'p-mad', end_place_id: 'p-new' })
  })

  it('sends null for a place the user cleared', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { start_place_id: 'p-mad', end_place_id: 'p-sev', start_place: PLACE('p-mad', 'Madrid Atocha', 'Europe/Madrid'), end_place: PLACE('p-sev', 'Sevilla Santa Justa', 'Europe/Madrid') })] })],
      confirmed,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Train' }))
    await screen.findByRole('group', { name: 'From' })
    await userEvent.click(screen.getByRole('button', { name: 'Change From' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ start_place_id: null, end_place_id: 'p-sev' })
  })

  it('shows an accommodation check-in in the place zone, not the device zone, and sends that zone', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { type: 'accommodation', details: {}, starts_at: '2026-11-10T06:00:00Z', start_location: 'Tokyo', end_location: null, start_place_id: 'p-tok', start_place: PLACE('p-tok', 'Hotel Tokyo', 'Asia/Tokyo'), timezone: 'Asia/Tokyo' })] })],
      confirmed,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Renfe' }))
    expect(await screen.findByText('Hotel Tokyo')).toBeInTheDocument()
    expect(screen.getByLabelText('Starts')).toHaveValue('2026-11-10T15:00')
    await userEvent.click(screen.getByRole('button', { name: 'Add hotel' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ timezone: 'Asia/Tokyo', start_place_id: 'p-tok', starts_at: '2026-11-10T06:00:00.000Z' })
  })

  it('shows a Los Angeles check-in as 15:00 and submits America/Los_Angeles', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { type: 'accommodation', details: {}, starts_at: '2026-11-10T23:00:00Z', start_place_id: 'p-la', start_place: PLACE('p-la', 'Hotel LA', 'America/Los_Angeles'), timezone: 'America/Los_Angeles' })] })],
      confirmed,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Renfe' }))
    expect(screen.getByLabelText('Starts')).toHaveValue('2026-11-10T15:00')
    await userEvent.click(screen.getByRole('button', { name: 'Add hotel' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ timezone: 'America/Los_Angeles' })
  })

  it('keeps the file zone for a draft without a place', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { type: 'other', details: {}, starts_at: '2026-11-05T08:00:00Z', timezone: 'Asia/Bangkok' })] })],
      confirmed,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Renfe' }))
    expect(await screen.findByLabelText('Starts')).toHaveValue('2026-11-05T15:00')
    await userEvent.click(screen.getByRole('button', { name: 'Add booking' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ timezone: 'Asia/Bangkok' })
  })
})

describe('import card (one ticket with four legs)', () => {
  const ZONES: Record<string, string> = { Hamburg: 'Europe/Berlin', Istanbul: 'Europe/Istanbul', Beijing: 'Asia/Shanghai' }
  function flight(index: number, number: string, from: string, to: string, starts_at: string, ends_at: string, over: Record<string, unknown> = {}) {
    return draft(index, {
      type: 'flight', provider: 'Turkish Airlines', confirmation_code: 'T7QK2M', starts_at, ends_at,
      start_location: from, end_location: to, start_place_id: `p-${from}`, end_place_id: `p-${to}`,
      start_place: { id: `p-${from}`, name: from, timezone: ZONES[from] }, end_place: { id: `p-${to}`, name: to, timezone: ZONES[to] },
      price_minor: 118460, currency: 'EUR', details: { flight_number: number }, ...over,
    })
  }
  const four = (over: Record<string, unknown>[] = [{}, {}, {}, {}]) => [
    flight(0, 'TK 1662', 'Hamburg', 'Istanbul', '2027-04-02T12:55:00Z', '2027-04-02T16:10:00Z', over[0]),
    flight(1, 'TK 88', 'Istanbul', 'Beijing', '2027-04-02T20:55:00Z', '2027-04-03T05:55:00Z', over[1]),
    flight(2, 'TK 89', 'Beijing', 'Istanbul', '2027-04-16T16:30:00Z', '2027-04-17T02:50:00Z', over[2]),
    flight(3, 'TK 1663', 'Istanbul', 'Hamburg', '2027-04-17T05:25:00Z', '2027-04-17T08:50:00Z', over[3]),
  ]

  type Body = { trip_id: string; booking: Record<string, unknown> }

  /** A stateful server: a fully handled email leaves the list. */
  async function server(drafts: ReturnType<typeof draft>[], options: { fail?: (index: number) => Response | 'throw' | undefined; missing?: number[]; gate?: Promise<void>; dates?: [string, string] } = {}) {
    const state = drafts.map((d) => ({ ...d }))
    const { calls } = await setup([], (c) => {
      const confirm = /\/drafts\/(\d+)\/confirm$/.exec(c.url)
      if (confirm) {
        const index = Number(confirm[1])
        const failure = options.fail?.(index)
        if (failure === 'throw') throw new TypeError('Failed to fetch')
        if (failure) return failure
        const finish = () => {
          state.find((d) => d.index === index)!.confirmed_booking_id = `b${index}` as never
          return JSON.stringify({ id: `b${index}`, trip_id: (c.body as Body).trip_id, original_missing: !!options.missing?.includes(index) })
        }
        const init = { status: 201, headers: { 'content-type': 'application/json' } }
        if (!options.gate) return new Response(finish(), init)
        return new Response(new ReadableStream({ async start(ctl) { await options.gate; ctl.enqueue(new TextEncoder().encode(finish())); ctl.close() } }), init)
      }
      if (c.method === 'GET' && c.url === '/api/inbox/emails') {
        const open = state.some((d) => !d.confirmed_booking_id && !d.dismissed)
        return Response.json(open ? [fileItem('f1', { drafts: state })] : [])
      }
      return undefined
    })
    await db.trips.update(TRIP_A, { title: 'China in April', start_date: options.dates?.[0] ?? '2027-04-02', end_date: options.dates?.[1] ?? '2027-04-17' })
    const sent = () => calls.filter((c) => c.method === 'POST').map((c) => ({ index: Number(/drafts\/(\d+)/.exec(c.url)![1]), ...(c.body as Body) }))
    const prices = () => sent().map((s) => s.booking.price_minor)
    return { calls, sent, prices }
  }

  const add = (name = 'Add 4 flights') => screen.findByRole('button', { name })
  const pick = (number: string) => screen.getByRole('checkbox', { name: new RegExp(`^Add ${number},`) })

  it('shows one trip picker, Outbound and Return and the connection times, with one total price', async () => {
    await server(four())
    renderAt('/inbox')
    expect(await screen.findByRole('heading', { name: 'Hamburg to Beijing and back' })).toBeInTheDocument()
    expect(screen.getAllByLabelText('Add to trip')).toHaveLength(1)
    expect(screen.getByRole('heading', { name: 'Outbound' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Return' })).toBeInTheDocument()
    expect(screen.getByText('4 h 45 min in Istanbul')).toBeInTheDocument()
    expect(screen.getByText('2 h 35 min in Istanbul')).toBeInTheDocument()
    expect(screen.getByText('€1,184.60')).toBeInTheDocument()
    expect(screen.getByText('T7QK2M')).toBeInTheDocument()
    expect(screen.getByText(/Fits your trip dates/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('adds four legs in departure order with the chosen trip, the edited code and one total price', async () => {
    const [a, b, c, d] = four()
    const { sent, prices } = await server([d, c, b, a])
    renderAt('/inbox')
    await userEvent.selectOptions(await screen.findByLabelText('Add to trip'), TRIP_B)
    await userEvent.click(screen.getByRole('button', { name: 'Edit booking code and price' }))
    const code = screen.getByLabelText('Booking code')
    await userEvent.clear(code)
    await userEvent.type(code, 'NEW123')
    await userEvent.click(await add())
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(sent().map((s) => s.index)).toEqual([0, 1, 2, 3])
    expect(sent().map((s) => s.trip_id)).toEqual([TRIP_B, TRIP_B, TRIP_B, TRIP_B])
    expect(sent().map((s) => s.booking.confirmation_code)).toEqual(['NEW123', 'NEW123', 'NEW123', 'NEW123'])
    expect(prices()).toEqual([118460, null, null, null])
    expect(sent().map((s) => s.booking.currency)).toEqual(['EUR', null, null, null])
    await waitFor(() => expect(syncEngine.syncNow).toHaveBeenCalledTimes(1))
  })

  it('sends the edited total', async () => {
    const { sent, prices } = await server(four())
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit booking code and price' }))
    const price = screen.getByLabelText('Total price')
    await userEvent.clear(price)
    await userEvent.type(price, '999.5')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getByText('€999.50')).toBeInTheDocument()
    await userEvent.click(await add())
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(prices()).toEqual([99950, null, null, null])
  })

  it('sends a price typed at one of two code-less legs with that leg only', async () => {
    const none = { price_minor: null, currency: null, confirmation_code: null }
    const { sent, prices } = await server(four([none, none]).slice(0, 2))
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit TK 1662' }))
    await userEvent.type(await screen.findByLabelText('Price'), '45')
    await userEvent.type(screen.getByLabelText('Currency'), 'EUR')
    await userEvent.click(await add('Add 2 flights'))
    await waitFor(() => expect(sent()).toHaveLength(2))
    expect(prices()).toEqual([4500, null])
  })

  it('treats a price typed into a ticket without one as the total', async () => {
    const none = { price_minor: null, currency: null }
    const { sent, prices } = await server(four([none, none, none, none]))
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit booking code and price' }))
    await userEvent.type(screen.getByLabelText('Total price'), '100')
    await userEvent.click(await add())
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(prices()).toEqual([10000, null, null, null])
  })

  it('keeps an unreadable total from being sent', async () => {
    const { sent } = await server(four())
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit booking code and price' }))
    const price = screen.getByLabelText('Total price')
    await userEvent.clear(price)
    await userEvent.type(price, 'abc')
    await userEvent.click(await add())
    expect(await screen.findByRole('alert')).toHaveTextContent('Price must be a number such as 120.50.')
    expect(sent()).toHaveLength(0)
  })

  it('puts the total on the earliest ticked leg when the first one is unticked, and keeps that leg', async () => {
    const { sent, prices } = await server(four())
    renderAt('/inbox')
    await add()
    await userEvent.click(pick('TK 1662'))
    await userEvent.click(await add('Add 3 flights'))
    await waitFor(() => expect(sent()).toHaveLength(3))
    expect(sent().map((s) => s.index)).toEqual([1, 2, 3])
    expect(prices()).toEqual([118460, null, null])
    expect((await screen.findByText('3 flights added to China in April')).closest('[role="status"]')).not.toBeNull()
    await waitFor(() => expect(screen.getAllByRole('listitem').filter((li) => li.classList.contains('legrow'))).toHaveLength(1))
    expect(pick('TK 1662')).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Add flights' })).toBeDisabled()
    expect(screen.getByRole('heading', { name: 'Hamburg to Istanbul' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Outbound' })).toBeNull()
    // the rest is added without a second total
    await userEvent.click(pick('TK 1662'))
    await userEvent.click(await add('Add 1 flight'))
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(prices()).toEqual([118460, null, null, null])
    expect(await screen.findByText('4 flights added to China in April')).toBeInTheDocument()
  })

  it('sends no total for legs added after a reload when a sibling is already confirmed', async () => {
    const { sent, prices } = await server(four([{ confirmed_booking_id: 'b0' }]))
    renderAt('/inbox')
    await userEvent.click(await add('Add 3 flights'))
    await waitFor(() => expect(sent()).toHaveLength(3))
    expect(prices()).toEqual([null, null, null])
  })

  it('shows the saved code and total after a reload and saves the remaining legs with that code', async () => {
    const { sent, prices } = await server(four())
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit booking code and price' }))
    const code = screen.getByLabelText('Booking code')
    await userEvent.clear(code)
    await userEvent.type(code, 'NEW123')
    const price = screen.getByLabelText('Total price')
    await userEvent.clear(price)
    await userEvent.type(price, '999.5')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    await userEvent.click(pick('TK 89'))
    await userEvent.click(pick('TK 1663'))
    await userEvent.click(await add('Add 2 flights'))
    await waitFor(() => expect(sent()).toHaveLength(2))
    expect(prices()).toEqual([99950, null])
    // the sync brings the saved bookings to the device; the page is opened again
    await db.bookings.bulkPut(
      sent().map((s) => ({ id: `b${s.index}`, version: 1, deleted_at: null, trip_id: TRIP_A, type: 'flight', confirmation_code: s.booking.confirmation_code, price_minor: s.booking.price_minor, currency: s.booking.currency })) as never,
    )
    cleanup()
    renderAt('/inbox')
    expect(await screen.findByText('NEW123')).toBeInTheDocument()
    expect(screen.getByText('€999.50')).toBeInTheDocument()
    expect(screen.queryByText('T7QK2M')).toBeNull()
    expect(screen.getByText('Saved with a booking added earlier.')).toBeInTheDocument()
    await userEvent.click(await add('Add 2 flights'))
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(sent().slice(2).map((s) => s.booking.confirmation_code)).toEqual(['NEW123', 'NEW123'])
    expect(prices().slice(2)).toEqual([null, null])
  })

  it('keeps different prices on their legs', async () => {
    const { sent, prices } = await server(four([{ price_minor: 1000 }, { price_minor: 2000 }, { price_minor: 3000 }, { price_minor: 4000 }]))
    renderAt('/inbox')
    await add()
    expect(screen.queryByText('Total price')).toBeNull()
    await userEvent.click(await add())
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(prices()).toEqual([1000, 2000, 3000, 4000])
  })

  it('opens an invalid leg and sends nothing', async () => {
    const { sent } = await server(four([{}, {}, { details: {} }]))
    renderAt('/inbox')
    await userEvent.click(await add())
    expect(await screen.findByRole('alert')).toHaveTextContent('Flight number is required.')
    expect(sent()).toHaveLength(0)
  })

  it.each([
    ['409', () => Response.json({ code: 'CONFLICT', message: 'x' }, { status: 409 }), 'already been handled'],
    ['413', () => Response.json({ code: 'storage_quota_exceeded', message: 'Quota full' }, { status: 413 }), 'Your storage is full'],
    ['network', () => 'throw' as const, 'Could not reach the server'],
  ])('stops at a %s failure on leg 3 and retries only the open legs without a second total', async (_name, failure, text) => {
    let failing = true
    const { sent, prices } = await server(four(), { fail: (i) => (failing && i === 2 ? failure() : undefined) })
    renderAt('/inbox')
    await userEvent.click(await add())
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.getByText('2 flights added to China in April')).toBeInTheDocument()
    expect(sent().map((s) => s.index)).toEqual([0, 1, 2])
    failing = false
    await userEvent.click(await add('Add 2 flights'))
    await waitFor(() => expect(sent()).toHaveLength(5))
    expect(sent().map((s) => s.index)).toEqual([0, 1, 2, 2, 3])
    expect(prices().slice(3)).toEqual([null, null])
  })

  it('holds the total on a retry even when the list cannot be refetched', async () => {
    let failing = true
    let listDown = false
    const { calls } = await setup([], (c) => {
      if (c.url.endsWith('/drafts/1/confirm') && failing) {
        listDown = true
        return Response.json({ code: 'CONFLICT', message: 'x' }, { status: 409 })
      }
      if (c.method === 'POST') return Response.json({ id: 'b', trip_id: TRIP_A }, { status: 201 })
      if (c.url === '/api/inbox/emails') return listDown ? new Response('down', { status: 500 }) : Response.json([fileItem('f1', { drafts: four() })])
      return undefined
    })
    renderAt('/inbox')
    await userEvent.click(await add())
    await screen.findByText(/already been handled/)
    failing = false
    await userEvent.click(await add('Add 3 flights'))
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(5))
    expect(calls.filter((c) => c.method === 'POST').map((c) => (c.body as Body).booking.price_minor)).toEqual([118460, null, null, null, null])
  })

  it('sends each leg once on a double tap and disables the controls while adding', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { sent } = await server(four(), { gate })
    renderAt('/inbox')
    const button = await add()
    await userEvent.dblClick(button)
    await waitFor(() => expect(button).toBeDisabled())
    expect(pick('TK 1662')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit TK 1662' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit booking code and price' })).toBeDisabled()
    expect(screen.getByLabelText('Add to trip')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Ignore file' })).toBeDisabled()
    expect(sent()).toHaveLength(1)
    release()
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(sent().map((s) => s.index)).toEqual([0, 1, 2, 3])
  })

  it('disables Add offline and with nothing ticked', async () => {
    await server(four())
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt('/inbox')
    expect(await add()).toBeDisabled()
  })

  it('shows an error at the picker and sends nothing without a trip', async () => {
    const no = { trip_id: null }
    const { sent } = await server(four([no, no, no, no]))
    renderAt('/inbox')
    const trip = await screen.findByLabelText('Add to trip')
    expect(trip).toHaveValue('')
    await userEvent.click(await add())
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a trip first.')
    expect(trip).toHaveAttribute('aria-invalid', 'true')
    expect(trip).toHaveFocus()
    expect(sent()).toHaveLength(0)
  })

  it('leaves the picker empty when the drafts matched several trips', async () => {
    await server(four([{}, {}, { trip_id: TRIP_B }, {}]))
    renderAt('/inbox')
    expect(await screen.findByLabelText('Add to trip')).toHaveValue('')
  })

  it('warns at the journeys outside the trip dates and still adds them', async () => {
    const { sent } = await server(four(), { dates: ['2027-04-03', '2027-04-16'] })
    renderAt('/inbox')
    expect(await screen.findByText(/Leaves 1 day before the trip starts on/)).toBeInTheDocument()
    expect(screen.getByText(/Leaves 1 day after the trip ends on/)).toBeInTheDocument()
    expect(screen.queryByText(/Fits your trip dates/)).toBeNull()
    await userEvent.click(await add())
    await waitFor(() => expect(sent()).toHaveLength(4))
  })

  it('names the count and the trip in the done card and links to its bookings, with a link per missing original', async () => {
    await server(four(), { missing: [1, 3] })
    renderAt('/inbox')
    await userEvent.click(await add())
    expect(await screen.findByRole('heading', { name: '4 flights added to China in April' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open bookings' })).toHaveAttribute('href', `/trips/${TRIP_A}/bookings`)
    expect(screen.getByText("Booking saved. The original file couldn't be attached.")).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open booking TK 88' })).toHaveAttribute('href', `/trips/${TRIP_A}/bookings/b1`)
    expect(screen.getByRole('link', { name: 'Open booking TK 1663' })).toHaveAttribute('href', `/trips/${TRIP_A}/bookings/b3`)
    expect(screen.queryByText(/Nothing to review/)).toBeNull()
  })

  it('counts mixed transport as bookings and gives each code its own block', async () => {
    const drafts = four()
    drafts[3] = draft(3, { confirmation_code: 'RAIL', starts_at: '2027-04-17T12:00:00Z', ends_at: '2027-04-17T14:00:00Z', price_minor: 3000 })
    const { sent, prices } = await server(drafts)
    renderAt('/inbox')
    await userEvent.click(await add('Add 4 bookings'))
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(prices()).toEqual([118460, null, null, 3000])
  })

  it('uses the card trip for a hotel in the same file', async () => {
    const no = { trip_id: null }
    const hotel = draft(4, { type: 'accommodation', details: {}, provider: 'Hotel', trip_id: null })
    const { calls } = await server([...four([no, no, no, no]), hotel])
    renderAt('/inbox')
    expect(await screen.findAllByLabelText('Add to trip')).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Add 5 bookings' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a trip first.')
    await userEvent.selectOptions(screen.getByLabelText('Add to trip'), TRIP_B)
    await userEvent.click(screen.getByRole('button', { name: 'Add 5 bookings' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/4/confirm'))).toBe(true))
    expect((calls.find((c) => c.url.endsWith('/drafts/4/confirm'))!.body as Body).trip_id).toBe(TRIP_B)
  })

  it('limits the booking code to the 100 characters the server takes', async () => {
    await server(four())
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Edit booking code and price' }))
    expect(screen.getByLabelText('Booking code')).toHaveAttribute('maxlength', '100')
  })

  it('saves the ticket code on a leg that has none of its own', async () => {
    const { sent } = await server(four([{}, { confirmation_code: null }, {}, { confirmation_code: null }]))
    renderAt('/inbox')
    await userEvent.click(await add())
    await waitFor(() => expect(sent()).toHaveLength(4))
    expect(sent().map((s) => s.booking.confirmation_code)).toEqual(['T7QK2M', 'T7QK2M', 'T7QK2M', 'T7QK2M'])
  })

  it('fills an always present status region and focuses it after a partial add', async () => {
    await server(four())
    renderAt('/inbox')
    await add()
    const status = within(screen.getByRole('article')).getByRole('status')
    expect(status).toBeEmptyDOMElement()
    await userEvent.click(pick('TK 1662'))
    await userEvent.click(await add('Add 3 flights'))
    await waitFor(() => expect(status).toHaveTextContent('3 flights added to China in April'))
    expect(status).toHaveTextContent('1 flight left to review')
    await waitFor(() => expect(status).toHaveFocus())
  })

  it('focuses the error after a failure that added some legs, and announces what was added and what is left', async () => {
    await server(four(), { fail: (i) => (i === 2 ? Response.json({ code: 'CONFLICT', message: 'x' }, { status: 409 }) : undefined) })
    renderAt('/inbox')
    await add()
    const status = within(screen.getByRole('article')).getByRole('status')
    await userEvent.click(await add())
    await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus())
    expect(status).toHaveTextContent('2 flights added to China in April')
    expect(status).toHaveTextContent('2 flights left to review')
  })

  it('focuses the error after a failure that added nothing', async () => {
    await server(four(), { fail: () => Response.json({ code: 'CONFLICT', message: 'x' }, { status: 409 }) })
    renderAt('/inbox')
    await userEvent.click(await add())
    const alert = await screen.findByRole('alert')
    await waitFor(() => expect(alert).toHaveFocus())
  })

  it('focuses the done card after everything was added', async () => {
    await server(four())
    renderAt('/inbox')
    await userEvent.click(await add())
    const heading = await screen.findByRole('heading', { name: '4 flights added to China in April' })
    await waitFor(() => expect(heading).toHaveFocus())
  })

  it('keeps the focus on an uploaded item when it has been read', async () => {
    let reads = 0
    await setup([], (c) => {
      if (c.method === 'GET' && c.url === '/api/inbox/emails') {
        reads += 1
        return Response.json([reads < 2 ? fileItem('f1', { status: 'pending', drafts: [] }) : fileItem('f1')])
      }
      return undefined
    })
    setInboxFocus('f1', TRIP_A)
    renderAt('/inbox')
    await screen.findByText('Reading…')
    await waitFor(() => expect(screen.getByRole('article')).toHaveFocus())
    await screen.findByRole('button', { name: 'Add 1 train' }, { timeout: 8000 })
    expect(screen.getByRole('article')).toHaveFocus()
  }, 15000)
  describe('editing a leg that would move', () => {
    const departs = () => screen.getByLabelText('Departs, local time')

    it('keeps the open leg in place while its date changes and regroups after Done with Edit focused', async () => {
      await server(four())
      renderAt('/inbox')
      await add()
      await userEvent.click(screen.getByRole('button', { name: 'Edit TK 88' }))
      await userEvent.click(screen.getByRole('button', { name: 'More details' }))
      const input = departs()
      input.focus()
      fireEvent.change(input, { target: { value: '2027-04-06T23:55' } })
      expect(departs()).toBe(input)
      expect(input).toHaveFocus()
      expect(screen.getByRole('button', { name: 'More details' })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('heading', { name: 'Outbound' })).toBeInTheDocument()
      // the row itself follows what is typed
      expect(screen.getByRole('button', { name: 'Close TK 88' })).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('Arrives, local time'), { target: { value: '2027-04-07T13:55' } })

      await userEvent.click(screen.getByRole('button', { name: 'Done' }))
      expect(screen.queryByRole('heading', { name: 'Outbound' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Edit TK 88' })).toHaveFocus()
    })

    it('adds in the edited departure order with the total on the earliest leg while the panel is open', async () => {
      const { sent, prices } = await server(four())
      renderAt('/inbox')
      await add()
      await userEvent.click(screen.getByRole('button', { name: 'Edit TK 1662' }))
      fireEvent.change(departs(), { target: { value: '2027-04-05T10:00' } })
      fireEvent.change(screen.getByLabelText('Arrives, local time'), { target: { value: '2027-04-05T16:00' } })
      await userEvent.click(await add())
      await waitFor(() => expect(sent()).toHaveLength(4))
      expect(sent().map((s) => s.index)).toEqual([1, 0, 2, 3])
      expect(prices()).toEqual([118460, null, null, null])
    })
  })

  it('words the done hint for several tickets when two of them carried a total', async () => {
    const drafts = four()
    drafts[3] = draft(3, { confirmation_code: 'RAIL', starts_at: '2027-04-17T12:00:00Z', ends_at: '2027-04-17T14:00:00Z', price_minor: 3000 })
    await server(drafts)
    renderAt('/inbox')
    await userEvent.click(await add('Add 4 bookings'))
    expect(await screen.findByText(/Each price is saved once, for its whole ticket\./)).toBeInTheDocument()
    expect(screen.queryByText(/for the whole ticket/)).toBeNull()
  })

  describe('desktop layout', () => {
    /** A viewport that can be resized across the breakpoint. */
    function viewport(wide: boolean) {
      const listeners = new Set<() => void>()
      let desktop = wide
      vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() {
          return query === DESKTOP_QUERY && desktop
        },
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      }))
      return (next: boolean) => act(() => {
        desktop = next
        listeners.forEach((fn) => fn())
      })
    }

    const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    const order = () => {
      const trip = screen.getByLabelText('Add to trip')
      const leg = pick('TK 1662')
      const total = screen.getByRole('button', { name: 'Edit booking code and price' })
      const ignore = screen.getByRole('button', { name: 'Ignore file' })
      const addButton = screen.getByRole('button', { name: 'Add 4 flights' })
      return { trip, leg, total, ignore, addButton }
    }

    it('orders the journeys before the summary, with Add above Ignore', async () => {
      viewport(true)
      await server(four())
      renderAt('/inbox')
      await add()
      const { trip, leg, total, ignore, addButton } = order()
      expect(document.querySelector('.import')).toHaveAttribute('data-layout', 'desktop')
      expect(before(leg, trip)).toBe(true)
      expect(before(trip, total)).toBe(true)
      expect(before(total, addButton)).toBe(true)
      expect(before(addButton, ignore)).toBe(true)
    })

    it('orders the trip before the journeys on a phone, with Ignore before Add', async () => {
      viewport(false)
      await server(four())
      renderAt('/inbox')
      await add()
      const { trip, leg, total, ignore, addButton } = order()
      expect(document.querySelector('.import')).toHaveAttribute('data-layout', 'phone')
      expect(before(trip, leg)).toBe(true)
      expect(before(leg, total)).toBe(true)
      expect(before(ignore, addButton)).toBe(true)
    })

    it('keeps edits, ticks and focus when the viewport crosses the breakpoint', async () => {
      const resize = viewport(false)
      await server(four())
      renderAt('/inbox')
      await add()
      await userEvent.click(pick('TK 89'))
      await userEvent.click(screen.getByRole('button', { name: 'Edit TK 88' }))
      const seat = screen.getByLabelText('Seat')
      await userEvent.type(seat, '14C')
      for (const wide of [true, false]) {
        resize(wide)
        expect(screen.getByLabelText('Seat')).toBe(seat)
        expect(seat).toHaveFocus()
        expect(seat).toHaveValue('14C')
        expect(pick('TK 89')).not.toBeChecked()
      }
      const trip = screen.getByLabelText('Add to trip')
      act(() => trip.focus())
      for (const wide of [true, false]) {
        resize(wide)
        expect(screen.getByLabelText('Add to trip')).toBe(trip)
        expect(trip).toHaveFocus()
      }
    })

    it('says which route each code belongs to when a file holds two tickets', async () => {
      viewport(true)
      const drafts = four()
      drafts[3] = draft(3, { confirmation_code: 'RAIL', starts_at: '2027-04-17T12:00:00Z', ends_at: '2027-04-17T14:00:00Z', price_minor: 3000 })
      await server(drafts)
      renderAt('/inbox')
      await add('Add 4 bookings')
      expect(screen.getByRole('group', { name: 'Madrid to Sevilla' })).toHaveTextContent('RAIL')
    })
  })
})

describe('single bookings (rumbo-c33d.5)', () => {
  const PLACE = { id: 'p-hotel', name: 'Jianguo Garden Hotel', timezone: 'Asia/Shanghai' }
  const hotel = (over: Record<string, unknown> = {}) =>
    draft(0, {
      type: 'accommodation', provider: 'Jianguo Garden Hotel', confirmation_code: 'H42',
      starts_at: '2027-04-03T07:00:00Z', ends_at: '2027-04-08T04:00:00Z', start_location: 'Beijing', end_location: null,
      start_place_id: PLACE.id, start_place: PLACE, timezone: PLACE.timezone, price_minor: 41200,
      details: { check_in_time: '15:00' }, ...over,
    })
  const UNTOUCHED = {
    type: 'accommodation', stop_id: null, provider: 'Jianguo Garden Hotel', confirmation_code: 'H42',
    starts_at: '2027-04-03T07:00:00.000Z', ends_at: '2027-04-08T04:00:00.000Z', price_minor: 41200, currency: 'EUR',
    details: { check_in_time: '15:00' }, timezone: 'Asia/Shanghai', start_place_id: 'p-hotel', end_place_id: null,
  }
  const flight = (index: number, number: string, from: string, to: string, day: string) =>
    draft(index, {
      type: 'flight', provider: 'Turkish Airlines', confirmation_code: 'T7QK2M', starts_at: `${day}T08:00:00Z`,
      ends_at: `${day}T12:00:00Z`, start_location: from, end_location: to, price_minor: 118460, details: { flight_number: number },
    })
  const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST').map((c) => ({ url: c.url, booking: (c.body as { booking: Record<string, unknown> }).booking }))
  const ok = (c: Call) => (c.method === 'POST' ? Response.json({ id: 'b1', trip_id: TRIP_A }, { status: 201 }) : undefined)

  async function open(drafts: ReturnType<typeof draft>[], respond = ok) {
    const result = await setup([email('e1', { drafts })], respond)
    await db.trips.update(TRIP_A, { start_date: '2027-04-02', end_date: '2027-04-17' })
    renderAt('/inbox')
    return result
  }

  it('shows a hotel summary without fields and adds it with one click', async () => {
    const { calls } = await open([hotel()])
    expect(await screen.findByRole('heading', { name: 'Jianguo Garden Hotel' })).toBeInTheDocument()
    expect(screen.getByText(/5 nights/)).toHaveTextContent('Apr 3 – Apr 8, 2027')
    expect(screen.getByText(/Check-in from/)).toHaveTextContent('Beijing')
    expect(screen.getByText('€412.00')).toBeInTheDocument()
    expect(screen.getByText(/Fits your trip dates/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Add hotel' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0].booking).toEqual(UNTOUCHED)
  })

  it('keeps an edit after Done and sends it', async () => {
    const { calls } = await open([hotel()])
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Jianguo Garden Hotel' }))
    const provider = screen.getByLabelText('Provider')
    await userEvent.clear(provider)
    await userEvent.type(provider, 'Garden Inn')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('button', { name: 'Edit Garden Inn' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Add hotel' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0].booking).toEqual({ ...UNTOUCHED, provider: 'Garden Inn' })
  })

  it('opens an invalid booking, focuses the error next to Done and sends nothing', async () => {
    const { calls } = await open([hotel({ ends_at: '2027-04-01T04:00:00Z' })])
    await userEvent.click(await screen.findByRole('button', { name: 'Add hotel' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/end/i)
    expect(alert.closest('form')).not.toBeNull()
    await waitFor(() => expect(alert).toHaveFocus())
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(posts(calls)).toHaveLength(0)
  })

  it('shows the error of a failed Done inside the form, next to Done', async () => {
    await open([hotel()])
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Jianguo Garden Hotel' }))
    await userEvent.clear(screen.getByLabelText('Price'))
    await userEvent.type(screen.getByLabelText('Price'), 'abc')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getByRole('alert').closest('form')).not.toBeNull()
  })

  it('shows no checkbox for the only booking of a card', async () => {
    await open([hotel()])
    await screen.findByRole('button', { name: 'Add hotel' })
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('does not show a removed From after a change to a transport type', async () => {
    const { calls } = await open([hotel({ provider: 'Trip.com', start_location: null })])
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Trip.com' }))
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'train')
    await userEvent.click(screen.getByRole('button', { name: 'Change From' }))
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByText(/Jianguo Garden Hotel/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0].booking).toMatchObject({ start_place_id: null })
  })

  const OUTSIDE = 'Outside your trip dates, Apr 2 – Apr 17, 2027. You can still add it.'

  it('ignores a booking without dates when saying the trip dates fit', async () => {
    await open([hotel(), hotel({ index: 1, provider: 'Kayak', starts_at: null, ends_at: null })])
    expect(await screen.findByText(/Fits your trip dates/)).toBeInTheDocument()
    expect(screen.queryByText(OUTSIDE)).toBeNull()
  })

  it('says nothing fits when no booking has dates', async () => {
    await open([hotel({ starts_at: null, ends_at: null })])
    await screen.findByRole('button', { name: 'Add hotel' })
    expect(screen.queryByText(/Fits your trip dates/)).toBeNull()
  })

  it('warns at a booking outside the trip dates', async () => {
    await open([hotel(), hotel({ index: 1, provider: 'Late', starts_at: '2027-04-18T07:00:00Z', ends_at: '2027-04-19T04:00:00Z' })])
    expect(await screen.findByText(OUTSIDE)).toBeInTheDocument()
    expect(screen.getByText(OUTSIDE).closest('li')).toHaveTextContent('Late')
    expect(screen.queryByText(/Fits your trip dates/)).toBeNull()
  })

  it('does not send a hidden place after the type changes to one without a place field (rumbo-11y.300)', async () => {
    const { calls } = await open([hotel()])
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Jianguo Garden Hotel' }))
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'activity')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByText(/Beijing/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Add activity' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0].booking).toMatchObject({ type: 'activity', start_place_id: null, end_place_id: null, details: {} })
  })

  it('keeps a booking changed to a transport type as a single with its own form', async () => {
    const { calls } = await open([hotel({ details: {} })])
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Jianguo Garden Hotel' }))
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'train')
    expect(screen.getByRole('group', { name: 'From' })).toHaveTextContent('Jianguo Garden Hotel')
    expect(screen.queryByText('Total price')).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0].booking).toMatchObject({ type: 'train', start_place_id: 'p-hotel', price_minor: 41200, confirmation_code: 'H42' })
  })

  it('adds two flights and a hotel with one card, one trip and one button; prices stay apart', async () => {
    const { calls } = await open([
      hotel({ index: 0 }),
      flight(1, 'TK 1663', 'Beijing', 'Hamburg', '2027-04-17'),
      flight(2, 'TK 1662', 'Hamburg', 'Beijing', '2027-04-02'),
    ])
    const button = await screen.findByRole('button', { name: 'Add 3 bookings' })
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(screen.getAllByLabelText('Add to trip')).toHaveLength(1)
    await userEvent.click(button)
    await waitFor(() => expect(posts(calls)).toHaveLength(3))
    expect(posts(calls).map((p) => p.url.match(/drafts\/(\d)/)![1])).toEqual(['2', '1', '0'])
    expect(posts(calls).map((p) => p.booking.price_minor)).toEqual([118460, null, 41200])
    expect(posts(calls)[2].booking).toEqual(UNTOUCHED)
    expect(await screen.findByText('3 bookings added to Lofoten')).toBeInTheDocument()
  })

  it.each([
    ['campsite', 'Add campsite'],
    ['car_rental', 'Add car rental'],
    ['activity', 'Add activity'],
    ['other', 'Add booking'],
  ])('names the button for a single %s', async (type, label) => {
    await open([hotel({ type, details: {} })])
    expect(await screen.findByRole('button', { name: label })).toBeEnabled()
  })
})

describe('draft times without a time zone', () => {
  const DEVICE = 'Asia/Tokyo'
  const place = (id: string, name: string, timezone: string) => ({ id, name, timezone })
  const BERLIN = { ...place('p-ber', 'Berlin Hbf', 'Europe/Berlin'), longitude: 13.37, latitude: 52.52, address: 'Berlin', country_code: 'DE', category: 'station' }
  const LISBON = { ...place('p-lis', 'Lisboa Oriente', 'Europe/Lisbon'), longitude: -9.1, latitude: 38.76, address: 'Lisboa', country_code: 'PT', category: 'station' }
  const HONOLULU = { ...place('p-hnl', 'Honolulu HNL', 'Pacific/Honolulu'), longitude: -157.92, latitude: 21.32, address: 'Honolulu', country_code: 'US', category: 'aerodrome' }
  const noted = (...fields: string[]) => fields.map((field) => ({ code: 'time_assumed_utc', params: { field } }))

  async function review(over: Record<string, unknown>) {
    vi.stubEnv('TZ', DEVICE)
    const { calls } = await setup([email('e1', { drafts: [draft(0, over)] })], (c) => {
      if (c.url.includes('Hon')) return Response.json([HONOLULU])
      if (c.url.startsWith('/api/places/search')) return Response.json(c.url.includes('Ber') ? [BERLIN] : [LISBON])
      if (c.url === '/api/inbox/emails/e1/drafts/0/confirm') return Response.json({ id: 'b1' }, { status: 201 })
      return undefined
    })
    renderAt('/inbox')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Edit Train' }))
    return {
      pick: async (label: 'From' | 'To', text: string, name: string) => {
        const change = screen.queryByRole('button', { name: `Change ${label}` })
        if (change) await user.click(change)
        await user.type(screen.getByLabelText(label), text)
        await user.click(await screen.findByRole('button', { name: new RegExp(name) }))
      },
      add: async () => {
        await user.click(screen.getByRole('button', { name: 'Add 1 train' }))
        await waitFor(() => expect(calls.some((c) => c.url.endsWith('/confirm'))).toBe(true))
        return calls.find((c) => c.url.endsWith('/confirm'))!.body as { booking: Record<string, unknown> }
      },
    }
  }

  const departs = () => screen.getByLabelText('Departs, local time')
  const arrives = () => screen.getByLabelText('Arrives, local time')

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ['2026-07-10', '04:55'],
    ['2026-11-10', '05:55'],
  ])('shows the printed departure and reads it in the picked airport zone (%s)', async (day, utc) => {
    const page = await review({ starts_at: `${day}T06:55:00+00:00`, note_codes: noted('starts_at') })
    expect(departs()).toHaveValue(`${day}T06:55`)

    await page.pick('From', 'Ber', 'Berlin Hbf')

    expect(departs()).toHaveValue(`${day}T06:55`)
    expect(await page.add()).toMatchObject({ booking: { starts_at: `${day}T${utc}:00.000Z` } })
  })

  it('reads a printed arrival in the zone of the departure, then in the picked arrival zone', async () => {
    const page = await review({
      starts_at: '2026-11-10T06:55:00+01:00',
      ends_at: '2026-11-10T09:30:00+00:00',
      start_place_id: 'p-ber',
      start_place: place('p-ber', 'Berlin Hbf', 'Europe/Berlin'),
      timezone: 'Europe/Berlin',
      note_codes: noted('ends_at'),
    })
    expect(departs()).toHaveValue('2026-11-10T06:55')
    expect(arrives()).toHaveValue('2026-11-10T09:30')

    await page.pick('To', 'Lis', 'Lisboa Oriente')

    expect(arrives()).toHaveValue('2026-11-10T09:30')
    expect(await page.add()).toMatchObject({
      booking: { starts_at: '2026-11-10T05:55:00.000Z', ends_at: '2026-11-10T09:30:00.000Z' },
    })
  })

  it('keeps a printed arrival that is earlier on the departure clock and saves it once the airport is picked', async () => {
    const page = await review({
      starts_at: '2026-11-10T23:00:00+09:00',
      ends_at: '2026-11-10T11:00:00+00:00',
      start_place_id: 'p-hnd',
      start_place: place('p-hnd', 'Tokyo Haneda', 'Asia/Tokyo'),
      timezone: 'Asia/Tokyo',
      note_codes: noted('ends_at'),
    })
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The end must not be before the start.')
    expect(arrives()).toHaveValue('2026-11-10T11:00')

    await page.pick('To', 'Hon', 'Honolulu HNL')

    expect(await page.add()).toMatchObject({
      booking: { starts_at: '2026-11-10T14:00:00.000Z', ends_at: '2026-11-10T21:00:00.000Z' },
    })
  })

  it('keeps the instant of a time that has its zone', async () => {
    const page = await review({ starts_at: '2026-11-10T06:55:00+00:00' })
    expect(departs()).toHaveValue('2026-11-10T15:55')

    await page.pick('From', 'Ber', 'Berlin Hbf')

    expect(departs()).toHaveValue('2026-11-10T07:55')
    expect(await page.add()).toMatchObject({ booking: { starts_at: '2026-11-10T06:55:00.000Z' } })
  })
})

describe('one-step add and summaries with printed times', () => {
  const noted = (...fields: string[]) => fields.map((field) => ({ code: 'time_assumed_utc', params: { field } }))
  const station = (name: string, timezone: string) => ({ id: `p-${name}`, name, timezone })

  async function open(drafts: ReturnType<typeof draft>[]) {
    vi.stubEnv('TZ', 'Asia/Tokyo')
    const { calls } = await setup([email('e1', { drafts })], (c) =>
      c.url.endsWith('/confirm') ? Response.json({ id: 'b1' }, { status: 201 }) : undefined,
    )
    renderAt('/inbox')
    await screen.findAllByRole('checkbox')
    return { sent: () => calls.filter((c) => c.method === 'POST').map((c) => (c.body as { booking: Record<string, unknown> }).booking) }
  }

  const rows = () => screen.getAllByRole('checkbox').map((box) => box.closest('li')!.textContent)

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('shows the printed times in the row, without a duration, and adds them in one step', async () => {
    const page = await open([
      draft(0, { starts_at: '2026-11-10T06:55:00+00:00', ends_at: '2026-11-10T09:30:00+00:00', note_codes: noted('starts_at', 'ends_at') }),
    ])
    expect(rows()[0]).toMatch(/6:55.*9:30/)
    expect(rows()[0]).not.toContain('2 h 35 min')

    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))

    await waitFor(() => expect(page.sent()).toHaveLength(1))
    expect(page.sent()[0]).toMatchObject({
      starts_at: '2026-11-09T21:55:00.000Z',
      ends_at: '2026-11-10T00:30:00.000Z',
      timezone: 'Asia/Tokyo',
    })
  })

  it('keeps a connection through an airport that was not found in order, with its printed wait', async () => {
    const shared = { type: 'flight', confirmation_code: 'T7QK2M', price_minor: null, currency: null, details: { flight_number: 'TK 1' } }
    await open([
      draft(0, {
        ...shared, start_location: 'Hamburg', end_location: 'Istanbul', start_place_id: 'p-Hamburg', start_place: station('Hamburg', 'Europe/Berlin'),
        starts_at: '2027-04-02T06:55:00+02:00', ends_at: '2027-04-02T11:30:00+00:00', note_codes: noted('ends_at'),
      }),
      draft(1, {
        ...shared, start_location: 'Istanbul', end_location: 'Beijing', end_place_id: 'p-Beijing', end_place: station('Beijing', 'Asia/Shanghai'),
        starts_at: '2027-04-02T13:00:00+00:00', ends_at: '2027-04-03T03:00:00+08:00', note_codes: noted('starts_at'),
      }),
    ])
    expect(screen.getByRole('heading', { name: 'Hamburg to Beijing' })).toBeInTheDocument()
    expect(screen.getByText('1 h 30 min in Istanbul')).toBeInTheDocument()
    expect(rows()[0]).toMatch(/6:55.*11:30/)
    expect(rows()[1]).toMatch(/1:00.*3:00/)
    expect(screen.queryByText(/total/)).toBeNull()
  })
})

describe('no editable trip', () => {
  it('says so, links to creating a trip and keeps the import', async () => {
    await setup([email('e1')])
    await db.memberships.clear()
    await db.memberships.bulkPut([{ trip_id: TRIP_V, role: 'viewer' }])
    renderAt('/inbox')
    expect(await screen.findByText('You have no trip you can edit yet.')).toBeInTheDocument()
    expect(screen.queryByLabelText('Add to trip')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Create a trip' })).toHaveAttribute('href', '/?new=true')
    expect(screen.getByText(/Mail e1/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Add 1 train' }))
    expect(screen.getByRole('link', { name: 'Create a trip' })).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('Create a trip first to add this.')
  })
})

const BOOKING_IMPORT_CATALOGS = import.meta.glob<Record<string, string>>('../../../locales/*/bookingImport.json', {
  eager: true,
  import: 'default',
})

describe('empty inbox text in every UI language', () => {
  it.each([
    ['en', 'email'],
    ['de', 'E-Mail'],
    ['es', 'correo'],
    ['fr', 'e-mail'],
  ])('mentions files and %s mail in the %s empty message', (lang, mailWord) => {
    const entry = Object.entries(BOOKING_IMPORT_CATALOGS).find(([path]) => path.includes(`/locales/${lang}/`))
    expect(entry).toBeDefined()
    const text = entry![1].empty
    expect(text).toContain('PDF')
    expect(text.toLowerCase()).toContain(mailWord.toLowerCase())
  })
})
