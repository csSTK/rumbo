import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../../app/router'
import { db } from '../../../shared/offline/db'
import { syncEngine } from '../../../shared/offline/instance'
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
    expect(screen.getByText('Mail e2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument()
    expect(screen.getByText('This email is too large to read.')).toBeInTheDocument()
  })

  it('shows an empty message', async () => {
    await setup([])
    renderAt('/inbox')
    expect(await screen.findByText(/Nothing to review/)).toBeInTheDocument()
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
    const trip = await screen.findByLabelText('Trip')
    expect(trip).toHaveValue(TRIP_A)
    expect(within(trip).queryByRole('option', { name: 'Viewer trip' })).toBeNull()
    await userEvent.selectOptions(trip, TRIP_B)
    const provider = screen.getByLabelText('Provider')
    await userEvent.clear(provider)
    await userEvent.type(provider, 'Iryo')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    const call = calls.find((c) => c.url.endsWith('/drafts/0/confirm'))!
    expect(call.method).toBe('POST')
    const body = call.body as { trip_id: string; booking: Record<string, unknown> }
    expect(body.trip_id).toBe(TRIP_B)
    expect(body.booking).toMatchObject({ type: 'train', provider: 'Iryo', confirmation_code: 'ABC123', price_minor: 4550, currency: 'EUR', details: { seat: '12A' } })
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
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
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
    expect(await screen.findByLabelText('Trip')).toHaveValue('')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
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
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('already been handled')
    status = 422
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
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
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Your storage is full'))
    expect(screen.queryByText(/Could not reach the server/)).not.toBeInTheDocument()
    status = 503
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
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
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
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
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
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
    const confirm = await screen.findByRole('button', { name: 'Confirm' })
    await userEvent.dblClick(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/drafts/0/confirm'))).toHaveLength(1)
    release()
  })

  it('disables Confirm offline', async () => {
    await setup([email('e1')])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderAt('/inbox')
    expect(await screen.findByRole('button', { name: 'Confirm' })).toBeDisabled()
  })

  it('shows a 403 on confirm as a permission message', async () => {
    await setup([email('e1')], (c) =>
      c.method === 'POST' ? Response.json({ code: 'FORBIDDEN', message: 'no' }, { status: 403 }) : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('You can only add bookings to trips you can edit.')
  })

  it('shows a 404 on confirm as a missing email or trip', async () => {
    await setup([email('e1')], (c) =>
      c.method === 'POST' ? Response.json({ code: 'NOT_FOUND', message: 'no' }, { status: 404 }) : undefined,
    )
    renderAt('/inbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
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
    expect(await screen.findByText('<b>Bold</b> ticket')).toBeInTheDocument()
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
    expect(await screen.findByText('The start time had no time zone, so UTC was assumed. Check it.')).toBeInTheDocument()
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
    expect(await screen.findByText('Not saved with this booking: gate')).toBeInTheDocument()
    expect(screen.queryByText(/Not saved with this booking:.*seat/)).toBeNull()
  })

  it('dismisses a draft and ignores an email', async () => {
    const { calls } = await setup([email('e1'), email('e2')], (c) =>
      c.method === 'POST' ? Response.json(email('e1', { status: 'ignored', drafts: [] })) : undefined,
    )
    renderAt('/inbox')
    await screen.findByText('Mail e1')
    await userEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0])
    await waitFor(() => expect(calls.some((c) => c.url === '/api/inbox/emails/e1/drafts/0/dismiss')).toBe(true))
    await userEvent.click(screen.getAllByRole('button', { name: 'Ignore email' })[1])
    await waitFor(() => expect(calls.some((c) => c.url === '/api/inbox/emails/e2/ignore')).toBe(true))
  })
})

function fileItem(id: string, over: Record<string, unknown> = {}) {
  return email(id, { kind: 'file', file_name: 'ticket.pdf', subject: '', sender: '', ...over })
}

describe('file imports', () => {
  it('shows the file name and an Imported file label instead of sender and subject', async () => {
    await setup([fileItem('f1', { drafts: [draft(0), draft(1, { provider: 'Iryo' })] })])
    renderAt('/inbox')
    expect(await screen.findByRole('heading', { name: 'ticket.pdf' })).toBeInTheDocument()
    expect(screen.getByText(/Imported file/)).toBeInTheDocument()
    expect(screen.queryByText('noreply@renfe.example')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Confirm' })).toHaveLength(2)
  })

  it('confirms one draft of a file and the list refreshes', async () => {
    let confirmed = false
    const { calls } = await setup([], (c) => {
      if (c.url === '/api/inbox/emails/f1/drafts/0/confirm') {
        confirmed = true
        return Response.json({ id: 'b1' }, { status: 201 })
      }
      if (c.method === 'GET' && c.url === '/api/inbox/emails')
        return Response.json([fileItem('f1', { drafts: [draft(0, { confirmed_booking_id: confirmed ? 'b1' : null }), draft(1, { provider: 'Iryo' })] })])
      return undefined
    })
    renderAt('/inbox')
    await userEvent.click((await screen.findAllByRole('button', { name: 'Confirm' }))[0])
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(await screen.findByText('Added: Renfe')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Confirm' })).toHaveLength(1)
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
    expect(await screen.findByRole('button', { name: 'Confirm' }, { timeout: 8000 })).toBeInTheDocument()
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
    await screen.findByRole('heading', { name: 'Imported file' })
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
    await userEvent.click((await screen.findAllByRole('button', { name: 'Confirm' }))[0])
    expect(await screen.findByText('Added: Renfe')).toBeInTheDocument()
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
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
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
    await userEvent.click((await screen.findAllByRole('button', { name: 'Confirm' }))[0])
    expect(await screen.findByText('Added: Renfe')).toBeInTheDocument()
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
    expect(await screen.findByRole('group', { name: 'From' })).toHaveTextContent('Madrid Atocha')
    expect(screen.getByRole('group', { name: 'To' })).toHaveTextContent('Sevilla Santa Justa')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ start_place_id: 'p-mad', end_place_id: 'p-sev', timezone: 'Europe/Madrid' })
  })

  it('sends the picked place instead of the extracted one', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { start_place_id: 'p-mad', end_place_id: 'p-sev', start_place: PLACE('p-mad', 'Madrid Atocha', 'Europe/Madrid'), end_place: PLACE('p-sev', 'Sevilla Santa Justa', 'Europe/Madrid') })] })],
      (c) => (c.url.startsWith('/api/places/search') ? Response.json([SEVILLA]) : confirmed(c)),
    )
    renderAt('/inbox')
    await screen.findByRole('group', { name: 'To' })
    await userEvent.click(screen.getByRole('button', { name: 'Change To' }))
    await userEvent.type(screen.getByLabelText('To'), 'Sevilla')
    await userEvent.click(await screen.findByRole('button', { name: /Sevilla Santa Justa/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ start_place_id: 'p-mad', end_place_id: 'p-new' })
  })

  it('sends null for a place the user cleared', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { start_place_id: 'p-mad', end_place_id: 'p-sev', start_place: PLACE('p-mad', 'Madrid Atocha', 'Europe/Madrid'), end_place: PLACE('p-sev', 'Sevilla Santa Justa', 'Europe/Madrid') })] })],
      confirmed,
    )
    renderAt('/inbox')
    await screen.findByRole('group', { name: 'From' })
    await userEvent.click(screen.getByRole('button', { name: 'Change From' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ start_place_id: null, end_place_id: 'p-sev' })
  })

  it('shows an accommodation check-in in the place zone, not the device zone, and sends that zone', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { type: 'accommodation', details: {}, starts_at: '2026-11-10T06:00:00Z', start_location: 'Tokyo', end_location: null, start_place_id: 'p-tok', start_place: PLACE('p-tok', 'Hotel Tokyo', 'Asia/Tokyo'), timezone: 'Asia/Tokyo' })] })],
      confirmed,
    )
    renderAt('/inbox')
    expect(await screen.findByText('Hotel Tokyo')).toBeInTheDocument()
    expect(screen.getByLabelText('Starts')).toHaveValue('2026-11-10T15:00')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ timezone: 'Asia/Tokyo', start_place_id: 'p-tok', starts_at: '2026-11-10T06:00:00.000Z' })
  })

  it('shows a Los Angeles check-in as 15:00 and submits America/Los_Angeles', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { type: 'accommodation', details: {}, starts_at: '2026-11-10T23:00:00Z', start_place_id: 'p-la', start_place: PLACE('p-la', 'Hotel LA', 'America/Los_Angeles'), timezone: 'America/Los_Angeles' })] })],
      confirmed,
    )
    renderAt('/inbox')
    await screen.findByText('Hotel LA')
    expect(screen.getByLabelText('Starts')).toHaveValue('2026-11-10T15:00')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ timezone: 'America/Los_Angeles' })
  })

  it('keeps the file zone for a draft without a place', async () => {
    const { calls } = await setup(
      [email('e1', { drafts: [draft(0, { type: 'other', details: {}, starts_at: '2026-11-05T08:00:00Z', timezone: 'Asia/Bangkok' })] })],
      confirmed,
    )
    renderAt('/inbox')
    expect(await screen.findByLabelText('Starts')).toHaveValue('2026-11-05T15:00')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/drafts/0/confirm'))).toBe(true))
    expect(confirmBody(calls)).toMatchObject({ timezone: 'Asia/Bangkok' })
  })
})
