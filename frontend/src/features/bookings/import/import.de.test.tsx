import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../../shared/i18n'
import { errorMessage } from './api'
import { InboxAddressCard } from './InboxAddressCard'
import { ImportInboxPage } from './ImportInboxPage'
import { db } from '../../../shared/offline/db'

afterEach(() => vi.unstubAllGlobals())

async function renderIn(component: () => React.ReactNode, fetchImpl: (url: string, init?: RequestInit) => Response) {
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => Promise.resolve(fetchImpl(url, init))))
  await i18n.changeLanguage('de')
  const root = createRootRoute()
  const page = createRoute({ getParentRoute: () => root, path: '/', component })
  const other = ['/settings', '/settings/ai', '/inbox'].map((path) => createRoute({ getParentRoute: () => root, path, component: () => null }))
  const router = createRouter({ routeTree: root.addChildren([page, ...other]), history: createMemoryHistory({ initialEntries: ['/'] }) })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('booking import in German', () => {
  it('translates the inbox address card', async () => {
    await renderIn(InboxAddressCard, (url) =>
      url.includes('/ai-settings')
        ? Response.json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null, default_model: null }] })
        : Response.json({ address: 'bookings+tok@rumbo.example' }),
    )
    expect(await screen.findByRole('heading', { name: 'Buchungsimport' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Kopieren' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Neue Adresse' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Importierte Buchungen prüfen' })).toBeInTheDocument()
  })

  it('translates the review screen with a failed email', async () => {
    await db.clearAll()
    await db.setMeta('cursor', 'c0')
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'Lofoten', start_date: null, end_date: null, travel_style: 'road_trip', created_at: 'x', updated_at: 'x' } as never)
    await db.memberships.put({ trip_id: 't1', role: 'owner' })
    const email = { id: 'm1', subject: 'Zug', sender: 'x@y.z', received_at: new Date(2026, 10, 11, 0, 30).toISOString() /* local day, not the UTC day, in non-UTC zones */, status: 'failed', error: 'ai_key_required', raw_available: true, drafts: [] }
    await renderIn(ImportInboxPage, (url) => (url.includes('/inbox/emails') ? Response.json([email]) : Response.json([])))
    expect(await screen.findByRole('heading', { name: 'Buchungsimport' })).toBeInTheDocument()
    expect(await screen.findByText('Füge deinen KI-Schlüssel hinzu, um Buchungs-E-Mails zu lesen.')).toBeInTheDocument()
    expect(screen.getByText(/11\. Nov\. 2026/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument()
  })

  it('maps error codes to German wording with a default', async () => {
    await i18n.changeLanguage('de')
    expect(errorMessage('ai_daily_limit')).toBe('Das tägliche KI-Limit ist erreicht. Versuch es morgen wieder.')
    expect(errorMessage('image_input_unsupported')).toBe('Dein Modell kann keine Bilder lesen.')
    expect(errorMessage('file_unreadable')).toBe('Wir konnten diese Datei nicht lesen.')
    expect(errorMessage('weird')).toBe('Diese E-Mail konnte nicht gelesen werden.')
    expect(errorMessage(null)).toBe('Diese E-Mail konnte nicht gelesen werden.')
  })

  it('shows a coded import note in German', async () => {
    await db.clearAll()
    await db.setMeta('cursor', 'c0')
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'Lofoten', start_date: null, end_date: null, travel_style: 'road_trip', created_at: 'x', updated_at: 'x' } as never)
    await db.memberships.put({ trip_id: 't1', role: 'owner' })
    const draft = { index: 0, type: 'train', provider: 'Renfe', confirmation_code: null, starts_at: null, ends_at: null, start_location: null, end_location: null, start_place_id: null, end_place_id: null, price_minor: null, currency: null, details: {}, trip_id: 't1', notes: [], note_codes: [{ code: 'time_assumed_utc', params: { field: 'ends_at' } }], confirmed_booking_id: null, dismissed: false }
    const email = { id: 'm1', subject: 'Zug', sender: 'x@y.z', received_at: '2026-11-11T10:00:00Z', status: 'needs_review', error: null, raw_available: true, drafts: [draft] }
    await renderIn(ImportInboxPage, (url) => Response.json(url.includes('/inbox/emails') ? [email] : []))
    expect(await screen.findByText('Bei der Endzeit fehlte die Zeitzone. Die Uhrzeit steht wie in der Buchung da: Prüf bitte Ort oder Zeitzone.')).toBeInTheDocument()
  })

  it('shows the missing-original notice in German', async () => {
    await db.clearAll()
    await db.setMeta('cursor', 'c0')
    await db.trips.put({ id: 't1', version: 1, deleted_at: null, title: 'Lofoten', start_date: null, end_date: null, travel_style: 'road_trip', created_at: 'x', updated_at: 'x' } as never)
    await db.memberships.put({ trip_id: 't1', role: 'owner' })
    const draft = { index: 0, type: 'train', provider: 'Renfe', confirmation_code: null, starts_at: null, ends_at: null, start_location: null, end_location: null, start_place_id: null, end_place_id: null, price_minor: null, currency: null, details: {}, trip_id: 't1', notes: [], confirmed_booking_id: null, dismissed: false }
    const email = { id: 'm1', subject: 'Zug', sender: 'x@y.z', received_at: '2026-11-11T10:00:00Z', status: 'needs_review', error: null, raw_available: true, drafts: [draft] }
    await renderIn(ImportInboxPage, (url, init) =>
      init?.method === 'POST' ? Response.json({ id: 'b1', trip_id: 't1', original_missing: true }, { status: 201 }) : Response.json(url.includes('/inbox/emails') ? [email] : []),
    )
    await userEvent.selectOptions(await screen.findByLabelText('Zur Reise hinzufügen'), 't1')
    await userEvent.click(screen.getByRole('button', { name: '1 Zug hinzufügen' }))
    expect(await screen.findByText('Buchung gespeichert. Die Originaldatei konnte nicht angehängt werden.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Buchung öffnen' })).toBeInTheDocument()
  })
})
