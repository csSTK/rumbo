import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meQuery } from '../auth/api'
import { onUnauthorized } from '../../shared/api/unauthorized'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { stubApi } from '../assistant/testUtil'
import { DayJournal } from './DayJournal'
import { UPLOAD_RESPONSE_MS, UPLOAD_STALL_MS, uploadFile, type JournalPhoto } from './api'
import { resetUploadStore } from './uploadStore'

const TRIP = 't1'
const DAY = 'd1'
const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en' as const, theme: 'system' as const }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

function photo(id: string, over: Partial<JournalPhoto> = {}): JournalPhoto {
  return { id, day_id: DAY, uploader_user_id: 'u1', width: 800, height: 600, taken_at: null, caption: null, content_type: 'image/jpeg', created_at: '2026-11-10T10:00:00Z', ...over }
}

/** XMLHttpRequest stand-in: the test drives progress and the final response. */
class FakeXhr {
  static last: FakeXhr | null = null
  static all: FakeXhr[] = []
  method = ''
  url = ''
  headers: Record<string, string> = {}
  withCredentials = false
  upload: { onprogress: ((e: unknown) => void) | null; onload: (() => void) | null } = { onprogress: null, onload: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  status = 0
  responseText = ''
  retryAfter: string | null = null
  body: FormData | null = null
  aborted = false
  abort() { this.aborted = true; this.onabort?.() }
  open(method: string, url: string) { this.method = method; this.url = url }
  setRequestHeader(k: string, v: string) { this.headers[k] = v }
  getResponseHeader(name: string) { return name === 'Retry-After' ? this.retryAfter : null }
  send(body: FormData) { this.body = body; FakeXhr.last = this; FakeXhr.all.push(this) }
  bodySent() { act(() => this.upload.onload?.()) }
  progress(loaded: number, total: number) { act(() => this.upload.onprogress?.({ lengthComputable: true, loaded, total })) }
  respond(status: number, json: unknown = {}, retryAfter: string | null = null) {
    this.status = status
    this.responseText = JSON.stringify(json)
    this.retryAfter = retryAfter
    act(() => this.onload?.())
  }
}

const TRACK_BODY = { id: 'tr', day_id: DAY, point_count: 42, source: 'gpx', created_at: 'x', geometry: { type: 'LineString', coordinates: [] } }
type Role = 'owner' | 'editor' | 'viewer'

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value })
  act(() => void window.dispatchEvent(new Event(value ? 'online' : 'offline')))
}

async function setup(role: Role = 'owner', photos: JournalPhoto[] = [], extra: Parameters<typeof stubApi>[0] = {}, cachedMe = true) {
  await db.clearAll()
  if (!cachedMe) await db.setMeta(USER_KEY, ME.id)
  await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: TRIP } as never)
  const calls = stubApi({
    [`GET /api/trips/${TRIP}/days/${DAY}/photos`]: () => Response.json(photos),
    [`GET /api/trips/${TRIP}/track-days`]: () => Response.json({ day_ids: [] }),
    [`GET /api/trips/${TRIP}/members`]: () => Response.json(MEMBERS),
    ...extra,
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (cachedMe) client.setQueryData(meQuery.queryKey, ME)
  render(
    <QueryClientProvider client={client}>
      <DayJournal tripId={TRIP} dayId={DAY} role={role} />
    </QueryClientProvider>,
  )
  return { calls, client }
}

beforeEach(() => {
  resetUploadStore()
  FakeXhr.last = null
  FakeXhr.all = []
  document.cookie = 'rumbo_csrf=tok%2F123; path=/'
  vi.stubGlobal('XMLHttpRequest', FakeXhr)
  setOnline(true)
})
afterEach(() => {
  cleanup()
  document.cookie = 'rumbo_csrf=; path=/; max-age=0'
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setOnline(true)
})

const image = (name = 'a.jpg') => new File(['x'], name, { type: 'image/jpeg' })

describe('note autosave', () => {
  it('shows the editor offline from the stored user id when me is not cached', async () => {
    setOnline(false)
    await setup('editor', [], { 'GET /api/auth/me': () => Response.json({}, { status: 500 }) }, false)
    await userEvent.type(await screen.findByLabelText('Your note for this day'), 'Hi')
    await waitFor(async () => expect((await db.journal_entries.toArray()).map((e) => e.text)).toEqual(['Hi']), { timeout: 3000 })
  })

  it('writes the note to the local store after a pause, and says so', async () => {
    await setup('editor')
    await userEvent.type(await screen.findByLabelText('Your note for this day'), 'Lovely beach')
    await waitFor(async () => expect((await db.journal_entries.toArray()).map((e) => e.text)).toEqual(['Lovely beach']), { timeout: 3000 })
    expect(await screen.findByText('Saved on this device')).toBeInTheDocument()
    const queued = await db.outbox.toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0].data).toEqual({ day_id: DAY, text: 'Lovely beach' })
  })

  it('autosaves offline and saves right away when the field loses focus', async () => {
    setOnline(false)
    await setup('owner')
    const box = await screen.findByLabelText('Your note for this day')
    await userEvent.type(box, 'Offline thoughts')
    await userEvent.tab()
    await waitFor(async () => expect((await db.journal_entries.toArray())[0]?.text).toBe('Offline thoughts'))
  })

  it('keeps the typed text, shows an error and retries on the next change when the store rejects the write', async () => {
    await setup('editor')
    const box = await screen.findByLabelText('Your note for this day')
    const failing = vi.spyOn(db.outbox, 'get').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    await userEvent.type(box, 'Lovely beach')
    await userEvent.tab()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save on this device')
    expect(box).toHaveValue('Lovely beach')
    failing.mockRestore()
    await userEvent.type(box, '!')
    await userEvent.tab()
    await waitFor(async () => expect((await db.journal_entries.toArray()).map((e) => e.text)).toEqual(['Lovely beach!']), { timeout: 3000 })
    expect(await screen.findByText('Saved on this device')).toBeInTheDocument()
  })

  it('shows my saved note and the notes of others read-only', async () => {
    await db.clearAll()
    await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: TRIP } as never)
    await db.journal_entries.bulkPut([
      { id: 'e1', version: 1, deleted_at: null, day_id: DAY, author_user_id: 'u1', text: 'Mine', created_at: '2026-11-10T10:00:00Z' },
      { id: 'e2', version: 1, deleted_at: null, day_id: DAY, author_user_id: 'u2', text: 'From Bo', created_at: '2026-11-10T11:00:00Z' },
    ] as never)
    stubApi({
      [`GET /api/trips/${TRIP}/days/${DAY}/photos`]: () => Response.json([]),
      [`GET /api/trips/${TRIP}/track-days`]: () => Response.json({ day_ids: [] }),
      [`GET /api/trips/${TRIP}/members`]: () => Response.json(MEMBERS),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    render(
      <QueryClientProvider client={client}>
        <DayJournal tripId={TRIP} dayId={DAY} role="editor" />
      </QueryClientProvider>,
    )
    expect(await screen.findByDisplayValue('Mine')).toBeInTheDocument()
    expect(await screen.findByText('From Bo')).toBeInTheDocument()
    expect(await screen.findByText('Bo')).toBeInTheDocument()
  })

  it('shows the author names of others from the stored member list while offline', async () => {
    await db.clearAll()
    await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: TRIP } as never)
    await db.setMeta(`members:${TRIP}`, MEMBERS)
    await db.journal_entries.put({ id: 'e2', version: 1, deleted_at: null, day_id: DAY, author_user_id: 'u2', text: 'From Bo', created_at: '2026-11-10T11:00:00Z' } as never)
    stubApi({})
    setOnline(false)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    render(
      <QueryClientProvider client={client}>
        <DayJournal tripId={TRIP} dayId={DAY} role="editor" />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('From Bo')).toBeInTheDocument()
    expect(await screen.findByText('Bo')).toBeInTheDocument()
  })

  it('names an author without a display name by the email local part, through the helper', async () => {
    await db.clearAll()
    await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: TRIP } as never)
    await db.setMeta(`members:${TRIP}`, [...MEMBERS, { user_id: 'u3', email: 'cy@example.com', display_name: '', role: 'editor' }])
    await db.journal_entries.put({ id: 'e3', version: 1, deleted_at: null, day_id: DAY, author_user_id: 'u3', text: 'From Cy', created_at: '2026-11-10T11:00:00Z' } as never)
    stubApi({})
    setOnline(false)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    render(
      <QueryClientProvider client={client}>
        <DayJournal tripId={TRIP} dayId={DAY} role="editor" />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('From Cy')).toBeInTheDocument()
    expect(await screen.findByText('cy')).toBeInTheDocument()
  })

  it('viewers get no editor, upload or GPX import, only the notes', async () => {
    await db.clearAll()
    await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: TRIP } as never)
    await db.journal_entries.put({ id: 'e2', version: 1, deleted_at: null, day_id: DAY, author_user_id: 'u2', text: 'From Bo' } as never)
    stubApi({
      [`GET /api/trips/${TRIP}/days/${DAY}/photos`]: () => Response.json([photo('p1')]),
      [`GET /api/trips/${TRIP}/track-days`]: () => Response.json({ day_ids: [] }),
      [`GET /api/trips/${TRIP}/members`]: () => Response.json(MEMBERS),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    render(
      <QueryClientProvider client={client}>
        <DayJournal tripId={TRIP} dayId={DAY} role="viewer" />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('From Bo')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Import GPX' })).toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: 'Open photo 1' }))
    const dialog = screen.getByRole('dialog', { name: 'Photo viewer' })
    expect(within(dialog).queryByRole('button', { name: 'Delete photo' })).toBeNull()
    expect(within(dialog).queryByRole('textbox')).toBeNull()
  })
})

describe('viewer with an own note', () => {
  async function mountWith(role: Role) {
    await db.clearAll()
    await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: TRIP } as never)
    await db.journal_entries.put({ id: 'e1', version: 1, deleted_at: null, day_id: DAY, author_user_id: 'u1', text: 'My own words' } as never)
    stubApi({
      [`GET /api/trips/${TRIP}/days/${DAY}/photos`]: () => Response.json([]),
      [`GET /api/trips/${TRIP}/track-days`]: () => Response.json({ day_ids: [] }),
      [`GET /api/trips/${TRIP}/members`]: () => Response.json(MEMBERS),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    render(
      <QueryClientProvider client={client}>
        <DayJournal tripId={TRIP} dayId={DAY} role={role} />
      </QueryClientProvider>,
    )
  }

  it('lists my own note read-only as You and hides the empty hint', async () => {
    await mountWith('viewer')
    expect(await screen.findByText('My own words')).toBeInTheDocument()
    expect(await screen.findByText('You')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByText('No notes for this day yet.')).toBeNull()
  })

  it('shows an editor their note once, in the box only', async () => {
    await mountWith('editor')
    expect(await screen.findByDisplayValue('My own words')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Notes from the group' })).toBeNull()
  })
})

describe('photo upload', () => {
  it('shows progress, then refreshes the grid', async () => {
    const { calls } = await setup('editor')
    await userEvent.upload(await screen.findByTestId('journal-photo-input'), image('beach.jpg'))
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    const xhr = FakeXhr.last!
    expect(xhr.method).toBe('POST')
    expect(xhr.url).toBe(`/api/trips/${TRIP}/days/${DAY}/photos`)
    expect(xhr.withCredentials).toBe(true)
    expect(xhr.headers['X-CSRF-Token']).toBe('tok/123')
    expect((xhr.body!.get('file') as File).name).toBe('beach.jpg')
    xhr.progress(50, 100)
    const bar = await screen.findByRole('progressbar', { name: 'Uploading beach.jpg' })
    expect((bar as HTMLProgressElement).value).toBe(50)
    const before = calls.filter((c) => c.key.endsWith('/photos')).length
    xhr.respond(201, photo('p9'))
    await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull())
    await waitFor(() => expect(calls.filter((c) => c.key.endsWith('/photos')).length).toBeGreaterThan(before))
  })

  it.each([
    [413, undefined, 'a.jpg is too large (15 MB at most).'],
    [415, undefined, 'a.jpg is not a JPEG, PNG or WebP image.'],
    [500, undefined, 'a.jpg could not be uploaded.'],
  ])('explains a %i answer', async (status, retryAfter, message) => {
    await setup('editor')
    await userEvent.upload(await screen.findByTestId('journal-photo-input'), image())
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    FakeXhr.last!.respond(status, { code: 'x', message: 'x' }, retryAfter ?? null)
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('waits out a 429 and sends the same file again', async () => {
    await setup('editor')
    await userEvent.upload(await screen.findByTestId('journal-photo-input'), image())
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    FakeXhr.last!.respond(429, { code: 'x', message: 'x' }, '1')
    expect(await screen.findByRole('status')).toHaveTextContent('a.jpg is waiting')
    expect(screen.queryByRole('alert')).toBeNull()
    await waitFor(() => expect(FakeXhr.all).toHaveLength(2), { timeout: 3000 })
    expect((FakeXhr.all[1].body!.get('file') as File).name).toBe('a.jpg')
  })

  it('lets me dismiss a file that waits out a 429, and the next one continues', async () => {
    await setup('editor')
    await userEvent.upload(await screen.findByTestId('journal-photo-input'), [image('a.jpg'), image('b.jpg')])
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    FakeXhr.last!.respond(429, { code: 'x', message: 'x' }, '60')
    expect(await screen.findByText('a.jpg is waiting: too many uploads, continuing in a moment.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(FakeXhr.all).toHaveLength(2))
    expect((FakeXhr.all[1].body!.get('file') as File).name).toBe('b.jpg')
    expect(screen.queryByText(/a\.jpg/)).toBeNull()
  })

  it('retries a failed upload with the same file', async () => {
    await setup('editor')
    await userEvent.upload(await screen.findByTestId('journal-photo-input'), image())
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    FakeXhr.last!.onerror?.()
    expect(await screen.findByRole('alert')).toHaveTextContent('a.jpg could not be uploaded.')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(FakeXhr.all).toHaveLength(2))
    expect((FakeXhr.all[1].body!.get('file') as File).name).toBe('a.jpg')
  })

  it('offers no retry for a refused file', async () => {
    await setup('editor')
    await userEvent.upload(await screen.findByTestId('journal-photo-input'), image())
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    FakeXhr.last!.respond(415, { code: 'x', message: 'x' })
    await screen.findByRole('alert')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('aborts an upload that sends no progress, and keeps progressing ones alive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const stalled = uploadFile('/x', image()).catch((e: unknown) => e)
      vi.advanceTimersByTime(UPLOAD_STALL_MS - 1)
      FakeXhr.last!.progress(1, 10)
      vi.advanceTimersByTime(UPLOAD_STALL_MS - 1)
      expect(FakeXhr.last!.aborted).toBe(false)
      vi.advanceTimersByTime(2)
      expect(await stalled).toMatchObject({ name: 'UploadError', status: 0 })
      expect(FakeXhr.last!.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for the server response after the body is sent, then aborts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = uploadFile('/x', image()).catch((e: unknown) => e)
      FakeXhr.last!.progress(10, 10)
      FakeXhr.last!.bodySent()
      FakeXhr.last!.progress(10, 10) // a late progress event must not shorten the window
      vi.advanceTimersByTime(UPLOAD_STALL_MS + 1)
      expect(FakeXhr.last!.aborted).toBe(false)
      vi.advanceTimersByTime(UPLOAD_RESPONSE_MS)
      expect(await pending).toMatchObject({ name: 'UploadError', status: 0 })
      expect(FakeXhr.last!.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a 401 to the session-expiry handler', async () => {
    const seen = vi.fn()
    const off = onUnauthorized(seen)
    await setup('editor')
    await userEvent.upload(await screen.findByTestId('journal-photo-input'), image())
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    FakeXhr.last!.respond(401, { code: 'unauthorized', message: 'x' })
    await screen.findByRole('alert')
    expect(seen).toHaveBeenCalledWith(`/trips/${TRIP}/days/${DAY}/photos`)
    off()
  })

  it('disables upload and GPX import offline and says why', async () => {
    setOnline(false)
    await setup('editor')
    expect(await screen.findByRole('button', { name: 'Add photos' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Import GPX' })).toBeDisabled()
    expect(screen.getByText('Photos and track imports need a connection.')).toBeInTheDocument()
  })
})

describe('GPX import', () => {
  it('uploads the file and shows the point count; an invalid file is explained', async () => {
    await setup('editor')
    const gpx = new File(['<gpx/>'], 'ride.gpx', { type: 'application/gpx+xml' })
    await userEvent.upload(await screen.findByTestId('journal-track-input'), gpx)
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    expect(FakeXhr.last!.url).toBe(`/api/trips/${TRIP}/days/${DAY}/track`)
    expect(FakeXhr.last!.headers['X-CSRF-Token']).toBe('tok/123')
    FakeXhr.last!.respond(422, { code: 'invalid_gpx', message: 'bad' })
    expect(await screen.findByRole('alert')).toHaveTextContent('ride.gpx is not a valid GPX file.')
  })

  it('shows an existing track', async () => {
    await setup('owner', [], {
      [`GET /api/trips/${TRIP}/track-days`]: () => Response.json({ day_ids: [DAY] }),
      [`GET /api/trips/${TRIP}/days/${DAY}/track`]: () => Response.json(TRACK_BODY),
    })
    expect(await screen.findByText('Track imported, 42 points')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Replace GPX' })).toBeInTheDocument()
  })

  it('still requests the day track when the track-days list fails', async () => {
    const { calls } = await setup('owner', [], {
      [`GET /api/trips/${TRIP}/track-days`]: () => Response.json({ code: 'boom', message: 'x' }, { status: 500 }),
      [`GET /api/trips/${TRIP}/days/${DAY}/track`]: () => Response.json(TRACK_BODY),
    })
    expect(await screen.findByText('Track imported, 42 points')).toBeInTheDocument()
    expect(calls.some((c) => c.key === `GET /api/trips/${TRIP}/days/${DAY}/track`)).toBe(true)
  })

  it('does not request the track of a day without one', async () => {
    const { calls } = await setup('owner')
    await screen.findByRole('button', { name: 'Import GPX' })
    await waitFor(() => expect(calls.some((c) => c.key.endsWith('/track-days'))).toBe(true))
    expect(calls.filter((c) => c.key.endsWith('/track'))).toEqual([])
  })

  it('loads the track after an upload made the flag true', async () => {
    let has = false
    const calls = (await setup('editor', [], {
      [`GET /api/trips/${TRIP}/track-days`]: () => Response.json({ day_ids: has ? [DAY] : [] }),
      [`GET /api/trips/${TRIP}/days/${DAY}/track`]: () => Response.json(TRACK_BODY),
    })).calls
    const gpx = new File(['<gpx/>'], 'ride.gpx', { type: 'application/gpx+xml' })
    await userEvent.upload(await screen.findByTestId('journal-track-input'), gpx)
    await waitFor(() => expect(FakeXhr.last).not.toBeNull())
    expect(calls.filter((c) => c.key.endsWith('/track'))).toEqual([])
    has = true
    FakeXhr.last!.respond(201, TRACK_BODY)
    expect(await screen.findByText('Track imported, 42 points')).toBeInTheDocument()
  })
})

describe('photo viewer', () => {
  const photos = [photo('p1', { caption: 'Sunrise' }), photo('p2', { uploader_user_id: 'u2' }), photo('p3', { uploader_user_id: 'u2' })]

  it('opens full size, steps with the keyboard and closes with Escape', async () => {
    await setup('owner', photos)
    await userEvent.click(await screen.findByRole('button', { name: 'Open photo 1' }))
    const dialog = screen.getByRole('dialog', { name: 'Photo viewer' })
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', `/api/trips/${TRIP}/photos/p1/file`)
    expect(within(dialog).getByText('1 of 3')).toBeInTheDocument()
    await userEvent.keyboard('{ArrowRight}')
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', `/api/trips/${TRIP}/photos/p2/file`)
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(within(dialog).getByText('1 of 3')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Photo viewer' })).toBeNull()
  })

  it('steps on a horizontal swipe', async () => {
    await setup('owner', photos)
    await userEvent.click(await screen.findByRole('button', { name: 'Open photo 1' }))
    const stage = screen.getByTestId('journal-viewer-stage')
    fireEvent.pointerDown(stage, { clientX: 300, clientY: 100, pointerId: 1 })
    fireEvent.pointerUp(stage, { clientX: 100, clientY: 110, pointerId: 1 })
    expect(screen.getByText('2 of 3')).toBeInTheDocument()
  })

  it('lets the owner caption and delete any photo', async () => {
    const { calls } = await setup('owner', photos, {
      [`PATCH /api/trips/${TRIP}/photos/p2`]: () => Response.json(photo('p2', { caption: 'Dinner' })),
      [`DELETE /api/trips/${TRIP}/photos/p2`]: () => new Response(null, { status: 204 }),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Open photo 2' }))
    const box = screen.getByLabelText('Caption')
    await userEvent.type(box, 'Dinner')
    await userEvent.tab()
    await waitFor(() => expect(calls.some((c) => c.key === `PATCH /api/trips/${TRIP}/photos/p2`)).toBe(true))
    expect(JSON.parse(calls.find((c) => c.key.startsWith('PATCH'))!.init!.body as string)).toEqual({ caption: 'Dinner' })
    await userEvent.click(screen.getByRole('button', { name: 'Delete photo' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('DELETE'))).toBe(true))
  })

  it('lets an editor delete only their own photos', async () => {
    await setup('editor', photos)
    await userEvent.click(await screen.findByRole('button', { name: 'Open photo 1' }))
    expect(screen.getByRole('button', { name: 'Delete photo' })).toBeInTheDocument()
    await userEvent.keyboard('{ArrowRight}')
    expect(screen.queryByRole('button', { name: 'Delete photo' })).toBeNull()
    expect(screen.queryByLabelText('Caption')).toBeNull()
  })
})
