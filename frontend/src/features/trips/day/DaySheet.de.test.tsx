import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { renderWithI18n } from '../../../test/renderWithI18n'
import { LOCAL_WRITE_TIMEOUT } from '../../../test/waits'
import { readDays, readLegs } from '../local'
import { seedItinerary, type SeedDay, type SeedStop } from '../testSeed'
import { StatefulDaySheet as DaySheet } from "../itinerary/statefulPlan";
import { formatBudget, formatDistance, formatDuration } from './stats'
import { etaLabel, stopMeta } from './StopRow'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Lissabon', start_date: '2027-06-01', end_date: '2027-06-04', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
const stop = (id: string, name: string, position: number, extra: Partial<SeedStop> = {}): SeedStop => ({
  id, position, place_id: `p-${id}`,
  place: { id: `p-${id}`, name, longitude: -9 + position / 10, latitude: 38 + position / 10, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null,
  source: 'manual', version: 1, ...extra,
})
const day = (id: string, position: number, stops: SeedStop[]): SeedDay => ({
  id, trip_id: TRIP_ID, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops,
})

async function render(days: SeedDay[], selectedId: string | null, opts: { stay?: { nights: number; dayIds: string[] }; style?: 'road_trip' | 'city_trip' } = {}) {
  await seedItinerary(trip, 'owner', structuredClone(days))
  if (opts.stay) {
    await db.places.put({
      id: 'p-porto', version: 1, deleted_at: null, name: 'Porto', longitude: -8.61, latitude: 41.15,
      country_code: 'PT', timezone: 'Europe/Lisbon',
    })
    await db.stays.put({
      id: 'st1', trip_id: TRIP_ID, place_id: 'p-porto', position: 0, nights: opts.stay.nights, notes: null, version: 1, deleted_at: null,
    })
    for (const id of opts.stay.dayIds) await db.days.update(id, { stay_id: 'st1' })
  }
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'no' }, { status: 404 }))))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <DaySheet
        tripId={TRIP_ID}
        days={await readDays(db, TRIP_ID)}
        selectedId={selectedId}
        onSelect={vi.fn()}
        canEdit
        role="owner"
        legs={await readLegs(db, TRIP_ID)}
        travelStyle={opts.style ?? 'road_trip'}
        issues={[]}
        dailyBudget={null}
        onRetryLegs={vi.fn()}
        retryingLegs={false}
        onPoiMarkers={vi.fn()}
        onChargerMarkers={vi.fn()}
        onPollMarkers={vi.fn()}
      />
    </QueryClientProvider>,
    { language: 'de' },
  )
  return userEvent.setup()
}

describe('DaySheet (de)', () => {
  it('labels the leg connector in German on a city trip', async () => {
    await render([day('d1', 0, [stop('a', 'Lissabon', 0), stop('b', 'Sintra', 1)])], 'd1', { style: 'city_trip' })
    expect(await screen.findByRole('link', { name: /Mit ÖPNV fahren/ })).toBeInTheDocument()
    expect(screen.getByTestId('leg-connector')).toHaveTextContent('Gehzeit unbekannt')
  })

  it('labels the sheet, day rows and the trip overview in German, with nights plurals', async () => {
    await render([day('d1', 0, []), day('d2', 1, []), day('d3', 2, [])], null, { stay: { nights: 3, dayIds: ['d1', 'd2', 'd3'] } })
    expect(await screen.findByRole('button', { name: 'Tag 3' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Tage' })).not.toBeInTheDocument()
    const stay = await screen.findByRole('group', { name: 'Aufenthalt Porto' })
    expect(within(stay).getByText('3 Nächte')).toBeInTheDocument()
    expect(within(stay).getByRole('button', { name: 'Weniger Nächte in Porto' })).toBeInTheDocument()
    expect(within(stay).getByRole('button', { name: 'Tag 2' })).toBeInTheDocument()
    expect(await within(stay).findByText('1. Juni – 3. Juni 2027')).toBeInTheDocument()
    expect(screen.getByText('Aufenthalt hinzufügen')).toBeInTheDocument()
  })

  it('uses the singular for one night', async () => {
    await render([day('d1', 0, [])], null, { stay: { nights: 1, dayIds: ['d1'] } })
    expect(await screen.findByText('1 Nacht')).toBeInTheDocument()
  })

  it('asks in German with plural forms before deleting a day with stops', async () => {
    const user = await render([day('d1', 0, [stop('a', 'Lissabon', 0), stop('b', 'Sintra', 1)])], 'd1')
    await user.click(await screen.findByRole('button', { name: 'Mehr zu diesem Tag' }))
    await user.click(await screen.findByRole('button', { name: 'Tag löschen' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Tag 1 löschen?' })
    await vi.waitFor(() => expect(dialog).toHaveTextContent('Mit gelöscht wird: 2 Stopps.'))
    expect(within(dialog).getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument()
  })

  it('asks with the singular for one stop', async () => {
    const user = await render([day('d1', 0, [stop('a', 'Lissabon', 0)])], 'd1')
    await user.click(await screen.findByRole('button', { name: 'Mehr zu diesem Tag' }))
    await user.click(await screen.findByRole('button', { name: 'Tag löschen' }))
    await vi.waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('Mit gelöscht wird: 1 Stopp.'))
  })

  it('shows stop rows, hints and the add-stop control in German', async () => {
    const user = await render([day('d1', 0, [stop('a', 'Lissabon', 0, { duration_minutes: 45 })]), day('d2', 1, [])], 'd1')
    expect(await screen.findByRole('button', { name: 'Details zu Lissabon' })).toHaveTextContent('Sehenswürdigkeit · 45 Min.')
    expect(screen.getByRole('button', { name: 'Lissabon umsortieren' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Lissabon entfernen' })).toBeInTheDocument()
    expect(screen.getByText('Stopp hinzufügen')).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Orte suchen' })).toHaveAttribute('placeholder', 'Ort suchen')
    await user.click(await screen.findByRole('button', { name: 'Mehr zu diesem Tag' }))
    expect(screen.getByRole('group', { name: 'Tag verwalten' })).toBeInTheDocument()
  })

  it('shows stop details in German', async () => {
    const user = await render([day('d1', 0, [stop('a', 'Lissabon', 0, { duration_minutes: 30, notes: 'x' })])], 'd1')
    await user.click(await screen.findByRole('button', { name: 'Details zu Lissabon' }))
    expect(screen.getByRole('button', { name: 'Zurück zum Tag' })).toBeInTheDocument()
    expect(screen.getByText('Dauer')).toBeInTheDocument()
    expect(screen.getByText('Notizen')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Bearbeiten' }))
    expect(screen.getByLabelText('Ankunft')).toBeInTheDocument()
    expect(screen.getByLabelText('Abfahrt')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Speichern' })).toBeInTheDocument()
  })
})

describe('day formatting helpers (de)', () => {
  it('writes eta text in German', async () => {
    await renderWithI18n(<span />, { language: 'de' })
    const base = {
      stop_id: 's', arrival: '10:30:00', departure: '11:30:00', arrival_fixed: false, departure_fixed: true,
      duration_minutes: 60, duration_is_default: false, unknown: false, next_day: true,
    }
    expect(etaLabel(base)).toBe('Ankunft ~10:30 (nächster Tag) · Abfahrt 11:30 (nächster Tag)')
    expect(etaLabel({ ...base, arrival: null, departure: null, unknown: true })).toBe('Ankunft unbekannt')
    expect(stopMeta(stop('a', 'x', 0, { duration_minutes: 20 }) as never)).toBe('Sehenswürdigkeit · 20 Min.')
  })

  it('formats distance and budget with the German locale and plurals', async () => {
    await renderWithI18n(<span />, { language: 'de' })
    expect(formatDistance(1500)).toBe('1,5 km')
    expect(formatDuration(5400)).toBe('1 Std. 30 Min.')
    expect(formatBudget(6000, 'EUR', null)).toMatch(/^60,00\s€ \/ Tag$/)
    expect(formatBudget(6000, 'EUR', 1)).toMatch(/^60,00\s€ \/ 1 Tag$/)
    expect(formatBudget(6000, 'EUR', 3)).toMatch(/^180,00\s€ \/ 3 Tage$/)
  })

  it('shows the sunrise and sunset line in German for a stay in the Lisbon zone', async () => {
    await render([day('d1', 0, [])], 'd1', { stay: { nights: 1, dayIds: ['d1'] } })
    // The sun line needs the trip and the stays, both live queries over the local store (a Dexie read
    // then a re-render), so wait with the local-store budget.
    expect(
      await screen.findByText('Sonnenaufgang 06:04 · Sonnenuntergang 21:00', {}, { timeout: LOCAL_WRITE_TIMEOUT }),
    ).toBeInTheDocument()
  })
})
