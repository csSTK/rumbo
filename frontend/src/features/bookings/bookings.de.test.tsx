import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { fetchAttachment, formatPrice, typeLabel } from './api'
import { groupBookings } from './group'
import type { Booking } from './api'

const TRIP = '11111111-1111-4111-8111-111111111111'
const at = (d: number, h: number) => new Date(2026, 10, d, h).toISOString()

const booking = (id: string, over: Record<string, unknown> = {}) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, stop_id: null, type: 'train', provider: 'Renfe',
  confirmation_code: 'ABC123', starts_at: at(10, 8), ends_at: null, start_place_id: null, end_place_id: null,
  price_minor: 4550, currency: 'EUR', details: { seat: '12A' }, has_attachment: false, source: 'manual',
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
})

afterEach(() => vi.unstubAllGlobals())

async function renderAt(path: string, rows: Record<string, unknown>[]) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null })
  await db.bookings.bulkPut(rows as never)
  vi.stubGlobal('fetch', vi.fn((url: string) =>
    url === '/api/auth/me' ? Promise.resolve(Response.json({ id: 'u1', email: 'a@b.c', display_name: null })) : Promise.reject(new Error(`unexpected ${url}`)),
  ))
  await i18n.changeLanguage('de')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('bookings in German', () => {
  it('translates the list, type labels, groups and price format', async () => {
    await renderAt(`/trips/${TRIP}/bookings`, [booking('b1'), booking('b3', { type: 'activity', provider: null, starts_at: null, details: {} })])
    expect(await screen.findByRole('heading', { name: 'Buchungen' })).toBeInTheDocument()
    const day = await screen.findByRole('region', { name: /^Tag 1 · / })
    expect(within(day).getByText('Zug')).toBeInTheDocument()
    expect(within(day).getByText(/45,50/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Ohne Datum' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Buchung hinzufügen' })).toBeInTheDocument()
  })

  it('translates the detail page and its field labels', async () => {
    await renderAt(`/trips/${TRIP}/bookings/b1`, [booking('b1')])
    expect(await screen.findByRole('heading', { name: 'Renfe' })).toBeInTheDocument()
    expect(screen.getByText('Sitzplatz')).toBeInTheDocument()
    expect(screen.getByText('Bestätigungscode')).toBeInTheDocument()
    expect(screen.getByText('Kein Ticket angehängt.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Bearbeiten' }))
    expect(screen.getByText('Details: Zug')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Fähre' })).toBeInTheDocument()
  })

  it('shows the form validation in German', async () => {
    await renderAt(`/trips/${TRIP}/bookings/new`, [])
    await userEvent.selectOptions(await screen.findByLabelText('Art'), 'flight')
    await userEvent.click(screen.getByRole('button', { name: 'Buchung speichern' }))
    expect(await screen.findByText('Flugnummer ist erforderlich.')).toBeInTheDocument()
  })
})

describe('booking helpers in German', () => {
  it('words a failed ticket download in German', async () => {
    await i18n.changeLanguage('de')
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('nope', { status: 500 }))))
    await expect(fetchAttachment('t', 'b')).rejects.toThrow('Das Ticket konnte nicht geladen werden.')
  })

  it('groups with German labels and formats type and price for de', async () => {
    await i18n.changeLanguage('de')
    const b = { id: 'a', version: 1, trip_id: 't', stop_id: null, type: 'other', provider: null, confirmation_code: null, starts_at: at(10, 9), ends_at: null, start_place_id: null, end_place_id: null, price_minor: null, currency: null, details: {}, has_attachment: false, source: 'manual' } as Booking
    expect(groupBookings([b, { ...b, id: 'u', starts_at: null }], 1, '2026-11-10').map((g) => g.label)).toEqual([expect.stringMatching(/^Tag 1 · /), 'Ohne Datum'])
    expect(typeLabel('car_rental')).toBe('Mietwagen')
    expect(formatPrice(1250, 'EUR')).toMatch(/12,50/)
  })
})
