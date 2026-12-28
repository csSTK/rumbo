import type { ApiMock } from './api'
import { FakeSyncServer, serveSync } from './syncServer'

export const TRIP_ID = '11111111-1111-4111-8111-111111111111'
export const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'China in April', start_date: '2027-04-02', end_date: '2027-04-17', travel_style: 'backpacking',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}

const ZONES: Record<string, string> = { Hamburg: 'Europe/Berlin', Istanbul: 'Europe/Istanbul', Beijing: 'Asia/Shanghai' }

export interface MockDraft {
  index: number
  confirmed_booking_id: string | null
  [key: string]: unknown
}

export function draft(index: number, over: Record<string, unknown> = {}): MockDraft {
  return {
    index, type: 'flight', provider: 'Turkish Airlines', confirmation_code: 'T7QK2M', starts_at: null, ends_at: null,
    start_location: null, end_location: null, start_place_id: null, end_place_id: null, price_minor: 118460,
    currency: 'EUR', details: {}, trip_id: TRIP_ID, notes: [], confirmed_booking_id: null, dismissed: false, ...over,
  }
}

function flight(index: number, number: string, from: string, to: string, starts_at: string, ends_at: string) {
  const place = (name: string) => ({ id: `00000000-0000-4000-8000-${String(Object.keys(ZONES).indexOf(name)).padStart(12, '0')}`, name, timezone: ZONES[name] })
  return draft(index, {
    starts_at, ends_at, start_location: from, end_location: to, start_place: place(from), end_place: place(to),
    start_place_id: place(from).id, end_place_id: place(to).id, details: { flight_number: number },
  })
}

/** Hamburg to Beijing and back over Istanbul: one ticket, four legs. */
export const fourFlights = () => [
  flight(0, 'TK 1662', 'Hamburg', 'Istanbul', '2027-04-02T12:55:00Z', '2027-04-02T16:10:00Z'),
  flight(1, 'TK 88', 'Istanbul', 'Beijing', '2027-04-02T20:55:00Z', '2027-04-03T05:55:00Z'),
  flight(2, 'TK 89', 'Beijing', 'Istanbul', '2027-04-16T16:30:00Z', '2027-04-17T02:50:00Z'),
  flight(3, 'TK 1663', 'Istanbul', 'Hamburg', '2027-04-17T05:25:00Z', '2027-04-17T08:50:00Z'),
]

export function inboxFile(id: string, drafts: MockDraft[], over: Record<string, unknown> = {}) {
  return {
    id, received_at: NOW, subject: '', sender: '', status: 'needs_review', error: null, raw_available: true,
    kind: 'file', file_name: 'e-ticket.pdf', drafts, ...over,
  }
}

/** The inbox as the server keeps it: a confirmed draft is marked, a fully handled item leaves the list. */
export function serveInbox(api: ApiMock, items: ReturnType<typeof inboxFile>[]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip })
  serveSync(api, server)
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  const open = (item: (typeof items)[number]) => item.status !== 'needs_review' || item.drafts.some((d) => !d.confirmed_booking_id)
  api.mock('GET', '/api/inbox/emails', { respond: () => items.filter(open) })
  const sent: { index: number; trip_id: string; booking: Record<string, unknown> }[] = []
  for (const item of items) {
    for (const d of item.drafts) {
      api.mock('POST', `/api/inbox/emails/${item.id}/drafts/${d.index}/confirm`, {
        respond: (request) => {
          const body = request.postDataJSON() as { trip_id: string; booking: Record<string, unknown> }
          sent.push({ index: d.index, ...body })
          d.confirmed_booking_id = `b-${d.index}`
          server.addBooking(`b-${d.index}`, TRIP_ID, { ...body.booking, source: 'file' })
          return { ...body.booking, id: `b-${d.index}`, trip_id: TRIP_ID, version: 1, has_attachment: true, source: 'file' }
        },
      })
    }
  }
  return { sent }
}
