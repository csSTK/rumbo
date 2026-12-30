import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { NotificationsSheet } from './NotificationsSheet'
import { renderInApp } from './testSupport'

const items = [
  {
    id: 'n1',
    kind: 'transport_delay',
    trip_id: 't1',
    payload: { label: 'ICE 123', minutes: 12, trip: 'Italy 2026', url: '/trips/t1' },
    read_at: null,
    created_at: '2026-11-12T08:00:00Z',
  },
  {
    id: 'n2',
    kind: 'settle_up',
    trip_id: 't1',
    payload: { trip: 'Italy 2026', url: '//evil.example/x' },
    read_at: null,
    created_at: '2026-11-11T08:00:00Z',
  },
  {
    id: 'n3',
    kind: 'something_new',
    trip_id: null,
    payload: { url: '/' },
    read_at: '2026-11-10T08:00:00Z',
    created_at: '2026-11-10T08:00:00Z',
  },
]

afterEach(async () => {
  await db.meta.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubApi(list: unknown = { items, unread_count: 2, has_more: false }) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    if (url.startsWith('/api/notifications?')) return Promise.resolve(Response.json(list))
    if (/^\/api\/notifications\/n\d\/read$/.test(url) && init?.method === 'POST')
      return Promise.resolve(Response.json({ ...items[0], read_at: '2026-11-13T00:00:00Z' }))
    if (url === '/api/notifications/read-all' && init?.method === 'POST')
      return Promise.resolve(new Response(null, { status: 204 }))
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

const posts = (fn: ReturnType<typeof stubApi>) =>
  fn.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url)

describe('NotificationsSheet', () => {
  it('renders each notification in the interface language, with a generic text for unknown kinds', async () => {
    stubApi()
    renderInApp(<NotificationsSheet onClose={() => undefined} />)
    expect(await screen.findByText('Delay on your trip')).toBeInTheDocument()
    expect(screen.getByText('ICE 123 is about 12 min late (Italy 2026).')).toBeInTheDocument()
    expect(screen.getByText('There are open balances in Italy 2026.')).toBeInTheDocument()
    expect(screen.getByText('You have a new notification.')).toBeInTheDocument()
  })

  it('renders German texts', async () => {
    stubApi()
    renderInApp(<NotificationsSheet onClose={() => undefined} />, { language: 'de' })
    expect(await screen.findByText('Verspätung auf deiner Reise')).toBeInTheDocument()
    expect(screen.getByText('ICE 123 hat ca. 12 Min. Verspätung (Italy 2026).')).toBeInTheDocument()
  })

  it('localizes the document kind and date of an expiry notification', async () => {
    const expiry = {
      id: 'n4',
      kind: 'document_expiring',
      trip_id: null,
      payload: { kind: 'id_card', date: '2026-12-01', url: '/documents' },
      read_at: null,
      created_at: '2026-11-12T08:00:00Z',
    }
    stubApi({ items: [expiry], unread_count: 1, has_more: false })
    const en = renderInApp(<NotificationsSheet onClose={() => undefined} />)
    expect(await screen.findByText('Your ID card expires on 12/01/2026.')).toBeInTheDocument()
    en.unmount()
    stubApi({ items: [{ ...expiry, payload: { kind: 'other_thing', date: '2026-12-01' } }], unread_count: 1, has_more: false })
    renderInApp(<NotificationsSheet onClose={() => undefined} />, { language: 'de' })
    expect(await screen.findByText('Dein Dokument (Dokument) läuft am 01.12.2026 ab.')).toBeInTheDocument()
  })

  describe('on-trip reminders', () => {
    const reminder = (id: string, kind: string, payload: Record<string, unknown>) => ({
      id,
      kind,
      trip_id: 't1',
      payload: { trip: 'Italy 2026', url: '/trips/t1/today', ...payload },
      read_at: null,
      created_at: '2026-11-12T08:00:00Z',
    })

    it('renders check-in, time to leave and check-out in English with mode, time and place', async () => {
      stubApi({
        items: [
          reminder('r1', 'check_in', { mode: 'flight', time: '10:45' }),
          reminder('r2', 'time_to_leave', { mode: 'train', time: '07:12' }),
          reminder('r3', 'lodging_check_out', { place: 'Hotel Rosa' }),
        ],
        unread_count: 3,
        has_more: false,
      })
      renderInApp(<NotificationsSheet onClose={() => undefined} />)
      expect(await screen.findByText('Time to check in')).toBeInTheDocument()
      expect(screen.getByText('Online check-in for your flight at 10:45 is usually open now (Italy 2026).')).toBeInTheDocument()
      expect(screen.getByText('Time to leave')).toBeInTheDocument()
      expect(screen.getByText('Leave in time for your train at 07:12 (Italy 2026).')).toBeInTheDocument()
      expect(screen.getByText('Check-out today')).toBeInTheDocument()
      expect(screen.getByText('You check out of Hotel Rosa today (Italy 2026).')).toBeInTheDocument()
    })

    it('renders the reminders in German with the translated mode word', async () => {
      stubApi({
        items: [
          reminder('r1', 'check_in', { mode: 'ferry', time: '09:30' }),
          reminder('r2', 'time_to_leave', { mode: 'bus', time: '06:05' }),
          reminder('r3', 'lodging_check_out', { place: 'Hotel Rosa' }),
        ],
        unread_count: 3,
        has_more: false,
      })
      renderInApp(<NotificationsSheet onClose={() => undefined} />, { language: 'de' })
      expect(await screen.findByText('Zeit zum Einchecken')).toBeInTheDocument()
      expect(screen.getByText('Online-Check-in ist meist jetzt offen: Fähre um 09:30 (Italy 2026).')).toBeInTheDocument()
      expect(screen.getByText('Zeit zum Aufbruch')).toBeInTheDocument()
      expect(screen.getByText('Brich rechtzeitig auf: Bus um 06:05 (Italy 2026).')).toBeInTheDocument()
      expect(screen.getByText('Heute Check-out')).toBeInTheDocument()
      expect(screen.getByText('Heute checkst du aus: Hotel Rosa (Italy 2026).')).toBeInTheDocument()
    })

    it('uses the neutral phrases for an unknown mode and a missing place, never a raw key', async () => {
      stubApi({
        items: [
          reminder('r1', 'check_in', { mode: 'hovercraft', time: '10:45' }),
          reminder('r2', 'time_to_leave', { mode: 'train', time: '07:12' }),
          reminder('r3', 'lodging_check_out', {}),
        ],
        unread_count: 3,
        has_more: false,
      })
      renderInApp(<NotificationsSheet onClose={() => undefined} />)
      expect(await screen.findByText('Online check-in for your departure at 10:45 is usually open now (Italy 2026).')).toBeInTheDocument()
      expect(screen.getByText('Leave in time for your train at 07:12 (Italy 2026).')).toBeInTheDocument()
      expect(screen.getByText('You check out of your trip today (Italy 2026).')).toBeInTheDocument()
      expect(document.body.textContent).not.toMatch(/\{\{|\{mode\}|\{place\}|kinds\.|documentKind\.|modes\./)
    })

    it('opens the trip Today view from a reminder link', async () => {
      const fn = stubApi({ items: [reminder('r1', 'lodging_check_out', { place: 'Hotel Rosa' })], unread_count: 1, has_more: false })
      renderInApp(<NotificationsSheet onClose={() => undefined} />)
      await userEvent.click(await screen.findByRole('button', { name: /Check-out today/ }))
      await waitFor(() => expect(posts(fn)).toContain('/api/notifications/r1/read'))
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/trips/t1/today'))
    })
  })

  describe('member_joined', () => {
    const joined = {
      id: 'n9',
      kind: 'member_joined',
      trip_id: 't1',
      payload: { name: 'Mia', trip: 'Italy 2026', url: '/trips/t1/members' },
      read_at: null,
      created_at: '2026-11-12T08:00:00Z',
    }

    it('renders in English and German', async () => {
      stubApi({ items: [joined], unread_count: 1, has_more: false })
      const en = renderInApp(<NotificationsSheet onClose={() => undefined} />)
      expect(await screen.findByText('New member')).toBeInTheDocument()
      expect(screen.getByText('Mia joined Italy 2026 via link.')).toBeInTheDocument()
      en.unmount()
      stubApi({ items: [joined], unread_count: 1, has_more: false })
      renderInApp(<NotificationsSheet onClose={() => undefined} />, { language: 'de' })
      expect(await screen.findByText('Neues Mitglied')).toBeInTheDocument()
      expect(screen.getByText('Mia ist Italy 2026 per Link beigetreten.')).toBeInTheDocument()
    })

    it('opens the Members page of the trip', async () => {
      stubApi({ items: [joined], unread_count: 1, has_more: false })
      renderInApp(<NotificationsSheet onClose={() => undefined} />)
      await userEvent.click(await screen.findByRole('button', { name: /New member/ }))
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/trips/t1/members'))
    })
  })

  it('shows the empty state', async () => {
    stubApi({ items: [], unread_count: 0, has_more: false })
    renderInApp(<NotificationsSheet onClose={() => undefined} />)
    expect(await screen.findByText('No notifications yet.')).toBeInTheDocument()
  })

  it('marks a tapped notification read and navigates to its link', async () => {
    const fn = stubApi()
    const onClose = vi.fn()
    renderInApp(<NotificationsSheet onClose={onClose} />)
    const row = await screen.findByRole('button', { name: /Delay on your trip/ })
    expect(within(row).getByText('Unread')).toBeInTheDocument()
    await userEvent.click(row)
    await waitFor(() => expect(posts(fn)).toContain('/api/notifications/n1/read'))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/trips/t1'))
    expect(onClose).toHaveBeenCalled()
  })

  it('does not navigate to a link that is not a same-origin path', async () => {
    const fn = stubApi()
    renderInApp(<NotificationsSheet onClose={() => undefined} />)
    await userEvent.click(await screen.findByRole('button', { name: /Time to settle up/ }))
    await waitFor(() => expect(posts(fn)).toContain('/api/notifications/n2/read'))
    expect(screen.getByTestId('location')).toHaveTextContent('/')
    expect(screen.getByTestId('location')).not.toHaveTextContent('evil')
  })

  it('marks everything read', async () => {
    const fn = stubApi()
    renderInApp(<NotificationsSheet onClose={() => undefined} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Mark all as read' }))
    await waitFor(() => expect(posts(fn)).toContain('/api/notifications/read-all'))
  })

  it('offline shows the last loaded list read-only', async () => {
    await db.setMeta('notifications', { items, unread_count: 2, has_more: false })
    const fn = vi.fn((_url: string, _init?: RequestInit) => Promise.reject(new TypeError('Failed to fetch')))
    vi.stubGlobal('fetch', fn)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderInApp(<NotificationsSheet onClose={() => undefined} />)
    expect(await screen.findByText('Delay on your trip')).toBeInTheDocument()
    expect(screen.getByText(/You're offline/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Delay on your trip/ }))
    expect(fn.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([])
  })

  it('shows an error when the list cannot be loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'x', message: 'x' }, { status: 500 }))))
    renderInApp(<NotificationsSheet onClose={() => undefined} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your notifications.')
  })

  it('shows more past 100 entries without ever asking for a limit above 100', async () => {
    const all = Array.from({ length: 130 }, (_, i) => ({
      id: `m${i}`,
      kind: 'something_new',
      trip_id: null,
      payload: {},
      read_at: null,
      created_at: '2026-11-10T08:00:00Z',
    }))
    const requested: string[] = []
    const fn = vi.fn((url: string) => {
      requested.push(url)
      const q = new URL(url, 'http://x').searchParams
      const limit = Number(q.get('limit'))
      const offset = Number(q.get('offset') ?? 0)
      if (limit > 100) return Promise.resolve(Response.json({ detail: 'too big' }, { status: 422 }))
      return Promise.resolve(
        Response.json({ items: all.slice(offset, offset + limit), unread_count: 130, has_more: offset + limit < 130 }),
      )
    })
    vi.stubGlobal('fetch', fn)
    renderInApp(<NotificationsSheet onClose={() => undefined} />)
    const user = userEvent.setup()
    for (let shown = 30; shown < 130; shown += 30) {
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(shown))
      await user.click(await screen.findByRole('button', { name: 'Show more' }))
    }
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(130))
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    expect(requested.every((u) => Number(new URL(u, 'http://x').searchParams.get('limit')) <= 100)).toBe(true)
  })

  describe('next page', () => {
    const many = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, i) => ({
        id: `${prefix}${i}`,
        kind: 'transport_delay',
        trip_id: 't1',
        payload: { label: `Train ${prefix}${i}`, minutes: 5, trip: 'Italy 2026' },
        read_at: null,
        created_at: '2026-11-10T08:00:00Z',
      }))
    const offsetOf = (url: string) => Number(new URL(url, 'http://x').searchParams.get('offset') ?? 0)

    it('shows a disabled Show more with a loading label while the next page loads', async () => {
      const all = many(31, 'm')
      let releaseSecond: (() => void) | undefined
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) => {
          if (offsetOf(url) === 0)
            return Promise.resolve(Response.json({ items: all.slice(0, 30), unread_count: 31, has_more: true }))
          return new Promise<Response>((resolve) => {
            releaseSecond = () => resolve(Response.json({ items: all.slice(30), unread_count: 31, has_more: false }))
          })
        }),
      )
      renderInApp(<NotificationsSheet onClose={() => undefined} />)
      await userEvent.click(await screen.findByRole('button', { name: 'Show more' }))
      const loading = await screen.findByRole('button', { name: 'Loading more…' })
      expect(loading).toBeDisabled()
      releaseSecond?.()
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(31))
      expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    })

    it('shows an inline error when the next page fails and Show more works again', async () => {
      const all = many(45, 'm')
      let failSecond = true
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) => {
          if (offsetOf(url) === 0)
            return Promise.resolve(Response.json({ items: all.slice(0, 30), unread_count: 45, has_more: true }))
          if (failSecond) return Promise.resolve(Response.json({ code: 'x', message: 'x' }, { status: 500 }))
          return Promise.resolve(Response.json({ items: all.slice(30), unread_count: 45, has_more: false }))
        }),
      )
      renderInApp(<NotificationsSheet onClose={() => undefined} />)
      const user = userEvent.setup()
      await user.click(await screen.findByRole('button', { name: 'Show more' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load more notifications. Try again.')
      expect(screen.getAllByRole('listitem')).toHaveLength(30)
      const again = screen.getByRole('button', { name: 'Show more' })
      expect(again).toBeEnabled()
      failSecond = false
      await user.click(again)
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(45))
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('shows an entry repeated across two pages once', async () => {
      const first = many(30, 'p')
      const second = [first[29], ...many(5, 'q')]
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) =>
          Promise.resolve(
            offsetOf(url) === 0
              ? Response.json({ items: first, unread_count: 36, has_more: true })
              : Response.json({ items: second, unread_count: 36, has_more: false }),
          ),
        ),
      )
      renderInApp(<NotificationsSheet onClose={() => undefined} />)
      await userEvent.click(await screen.findByRole('button', { name: 'Show more' }))
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(35))
      expect(screen.getAllByText('Train p29 is about 5 min late (Italy 2026).')).toHaveLength(1)
    })
  })
})
