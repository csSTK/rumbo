import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TripPage } from './TripPage'
import { seedItinerary, type SeedDay } from './testSeed'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string; 'aria-label'?: string; role?: string }) => (
    <a href={to} aria-label={rest['aria-label']} role={rest.role}>{children}</a>
  ),
  useNavigate: () => vi.fn(),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-08', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: 6000,
  daily_budget_currency: 'EUR', cover_image_url: null, version: 1,
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', role: 'owner',
}
const day = (id: string, position: number): SeedDay => ({
  id, trip_id: TRIP_ID, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [],
})

async function renderPage(role: 'owner' | 'editor' | 'viewer' = 'owner', days: SeedDay[] = [day('d1', 0), day('d2', 1)]) {
  await seedItinerary(trip, role, days)
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <TripPage tripId={TRIP_ID} overview />
    </QueryClientProvider>,
    { language: 'de' },
  )
}

describe('TripPage (de)', () => {
  it('shows the German menu on the phone and the header meta with localized dates, style and budget on desktop', async () => {
    await renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.getByRole('link', { name: 'Alle Reisen' })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Mehr' }))
    for (const name of ['Heute', 'Reise bearbeiten', 'Teilen', 'Mitglieder', 'Packliste', 'Merkliste', 'Reisegeschichte', 'Reise löschen']) {
      expect(screen.getByRole('menuitem', { name })).toBeInTheDocument()
    }
    const bar = screen.getByRole('navigation', { name: 'Reise' })
    expect(within(bar).getByRole('link', { name: 'Buchungen' })).toBeInTheDocument()
  })

  it('shows the header meta with localized dates, style and budget on desktop', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    const meta = document.querySelector('.trip-page__meta')
    expect(meta).toHaveTextContent(/1\. Juni – 8\. Juni 2027/)
    expect(meta).toHaveTextContent('Roadtrip')
    expect(meta).toHaveTextContent(/60,00\s€ \/ Tag/)
  })

  it('asks in German before deleting the trip', async () => {
    await renderPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Mehr' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Reise löschen' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Diese Reise löschen?' })
    expect(within(dialog).getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Löschen' })).toBeInTheDocument()
  })

  it('opens the German edit sheet', async () => {
    await renderPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Mehr' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Reise bearbeiten' }))
    const dialog = await screen.findByRole('dialog', { name: 'Reise bearbeiten' })
    expect(within(dialog).getByLabelText('Titel')).toHaveValue('Portugal')
    expect(within(dialog).getByLabelText('Startdatum')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Fahrzeug')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Tagesbudget pro Person')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Währung')).toBeInTheDocument()
    expect(within(dialog).getByRole('radio', { name: 'Städtereise' })).toBeInTheDocument()
    await user.clear(within(dialog).getByLabelText('Titel'))
    await user.click(within(dialog).getByRole('button', { name: 'Speichern' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Gib deiner Reise einen Titel.')
  })

  it('shows the German itinerary with day rows', async () => {
    await renderPage()
    const sheet = await screen.findByRole('region', { name: 'Tagesplan' })
    expect(await within(sheet).findByRole('button', { name: 'Tag 1' })).toBeInTheDocument()
    expect(within(sheet).queryByRole('button', { name: 'Reise' })).not.toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: 'Tag 1' })).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: 'Tag 2' })).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: 'Tag hinzufügen' })).toBeInTheDocument()
  })
})
