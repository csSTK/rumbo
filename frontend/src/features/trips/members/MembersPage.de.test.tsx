import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../../app/router'
import { db } from '../../../shared/offline/db'
import { renderWithI18n } from '../../../test/renderWithI18n'
import { InvitationsSection } from './InvitationsSection'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

async function renderMembers() {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP_ID, title: 'Lofoten', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: null,
    max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
    cover_image_url: null, version: 1, created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', deleted_at: null,
  } as never)
  await db.memberships.put({ trip_id: TRIP_ID, role: 'owner' })
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url === '/api/auth/me') return Promise.resolve(Response.json({ id: 'u1', email: 'ada@example.com', display_name: null }))
      if (url === `/api/trips/${TRIP_ID}/members`)
        return Promise.resolve(
          Response.json([
            { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
            { user_id: 'u2', email: 'bob@example.com', display_name: 'Bob', role: 'editor' },
            { user_id: 'u3', email: 'cy@example.com', display_name: 'Cy', role: 'owner' },
          ]),
        )
      if (url === `/api/trips/${TRIP_ID}/members/me`) return Promise.resolve(Response.json({ role: 'owner', count_in_visited: true }))
      if (url === `/api/trips/${TRIP_ID}/invites`)
        return Promise.resolve(
          Response.json([{ id: 'i9', email: 'dee@example.com', role: 'viewer', status: 'pending', created_at: '2026-11-10T10:00:00Z' }]),
        )
      return Promise.reject(new Error(`unexpected ${url}`))
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP_ID}/members`] }))
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
    { language: 'de' },
  )
}

describe('MembersPage (de)', () => {
  it('shows German labels, roles and invite form', async () => {
    await renderMembers()
    expect(await screen.findByRole('heading', { name: 'Mitglieder' })).toBeInTheDocument()
    const bob = await screen.findByRole('listitem', { name: 'Bob' })
    expect(within(bob).getByRole('combobox', { name: 'Rolle von Bob' })).toHaveDisplayValue('Bearbeiter')
    expect(within(bob).getByRole('button', { name: 'Bob entfernen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reise verlassen' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Offene Einladungen' })).toBeInTheDocument()
    expect(screen.getByText('Einladung ausstehend')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Jemanden einladen' })).toBeInTheDocument()
    expect(screen.getByLabelText('E-Mail')).toBeInTheDocument()
    expect(screen.getByLabelText('Rolle der Einladung')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Zurück zur Reise' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Für mich' })).toBeInTheDocument()
    expect(await screen.findByRole('switch', { name: 'In „Wo ich war“ zählen' })).toBeInTheDocument()
  })
})

describe('MembersPage confirm (de)', () => {
  it('asks in German before removing and leaving', async () => {
    await renderMembers()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Bob entfernen' }))
    let dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Bob entfernen?' })).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Abbrechen' }))
    await user.click(screen.getByRole('button', { name: 'Reise verlassen' }))
    dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Reise verlassen?' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Reise verlassen' })).toBeInTheDocument()
  })
})

describe('InvitationsSection (de)', () => {
  it('shows the invitation in German', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json([
            { id: 'i1', trip_id: 't1', trip_title: 'Lofoten', role: 'editor', invited_by_name: 'Ada', created_at: '2026-11-10T10:00:00Z' },
          ]),
        ),
      ),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <InvitationsSection />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByRole('heading', { name: 'Einladungen' })).toBeInTheDocument()
    expect(screen.getByText('Ada hat dich als Bearbeiter eingeladen')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Einladung zu Lofoten annehmen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Einladung zu Lofoten ablehnen' })).toBeInTheDocument()
  })
})
