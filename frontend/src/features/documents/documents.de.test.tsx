import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { DocumentsPage } from './DocumentsPage'
import { expiryBadge } from './expiry'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { ReactElement } from 'react'

function routed(page: ReactElement) {
  const root = createRootRoute()
  const documents = createRoute({ getParentRoute: () => root, path: '/documents', component: () => page })
  const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: () => null })
  return createRouter({
    routeTree: root.addChildren([documents, settings]),
    history: createMemoryHistory({ initialEntries: ['/documents'] }),
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('expiryBadge in German', () => {
  const now = new Date(2026, 10, 11, 12)
  it('words and formats the badge for the app language', async () => {
    await i18n.changeLanguage('de')
    expect(expiryBadge('2026-11-10', now)?.label).toBe('Abgelaufen')
    expect(expiryBadge('2026-11-11', now)?.label).toBe('Läuft heute ab')
    expect(expiryBadge('2026-11-12', now)?.label).toBe('Läuft in 1 Tag ab')
    expect(expiryBadge('2026-11-20', now)?.label).toBe('Läuft in 9 Tagen ab')
    expect(expiryBadge('2027-03-05', now)?.label).toBe('Läuft am 5. März 2027 ab')
  })

  it('uses the English date format in en, not a fixed locale', () => {
    expect(expiryBadge('2027-03-05', now)?.label).toBe('Expires Mar 5, 2027')
  })
})

describe('DocumentsPage in German', () => {
  it('translates the page, group headings and the add sheet', async () => {
    await db.clearAll()
    const docs = [{ id: 'a', kind: 'passport', title: 'Pass Ada', expires_on: null, trip_id: null, content_type: 'application/pdf', size: 3, created_at: '2026-11-01T10:00:00Z' }]
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(docs))))
    await i18n.changeLanguage('de')
    render(
      <RouterProvider router={routed(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DocumentsPage /></QueryClientProvider>)} />
    )
    expect(await screen.findByRole('heading', { name: 'Dokumente' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Reisepässe' })).toBeInTheDocument()
    expect(screen.getByText('Offline verfügbar')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Dokument hinzufügen' }))
    expect(screen.getByRole('option', { name: 'Personalausweis' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hochladen' })).toBeInTheDocument()
  })

  it('shows a German sentence for a generic API error code when an upload is refused', async () => {
    await db.clearAll()
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        Promise.resolve(
          (init?.method ?? 'GET') === 'GET'
            ? Response.json([])
            : Response.json({ code: 'forbidden', message: 'Nope.' }, { status: 403 }),
        ),
      ),
    )
    await i18n.changeLanguage('de')
    render(
      <RouterProvider router={routed(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DocumentsPage /></QueryClientProvider>)} />
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Dokument hinzufügen' }))
    const dialog = screen.getByRole('dialog', { name: 'Dokument hinzufügen' })
    await userEvent.upload(within(dialog).getByLabelText('Datei'), new File(['x'], 'a.pdf', { type: 'application/pdf' }))
    await userEvent.type(within(dialog).getByLabelText('Titel'), 'Ding')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hochladen' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Dafür fehlt dir die Berechtigung.')
  })
})
