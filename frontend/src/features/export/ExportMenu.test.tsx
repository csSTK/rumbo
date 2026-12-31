import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { seedItinerary, type SeedDay, type SeedStop } from '../trips/testSeed'
import { ExportMenu } from './ExportMenu'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = (title: string, over: Record<string, unknown> = {}) => ({
  id: TRIP_ID,
  title,
  start_date: '2027-06-01',
  end_date: '2027-06-02',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  ...over,
})

const stop = (id: string, name: string, position: number): SeedStop => ({
  id,
  position,
  place_id: `p-${id}`,
  place: { id: `p-${id}`, name, longitude: -9 + position / 10, latitude: 38 + position / 10, country_code: 'PT' },
  kind: 'sight',
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: 'manual',
  version: 1,
})

const days: SeedDay[] = [
  {
    id: 'd1',
    trip_id: TRIP_ID,
    position: 0,
    title: null,
    notes: null,
    overnight_stop_id: null,
    version: 1,
    stops: [stop('s1', 'Sintra', 0)],
  },
  {
    id: 'd2',
    trip_id: TRIP_ID,
    position: 1,
    title: null,
    notes: null,
    overnight_stop_id: null,
    version: 1,
    stops: [stop('s2', 'Evora', 0)],
  },
]

async function seed(title = 'Portugal', role: 'owner' | 'editor' | 'viewer' = 'owner') {
  await seedItinerary(trip(title), role, days)
  await db.bookings.put({
    id: 'b1',
    trip_id: TRIP_ID,
    version: 1,
    deleted_at: null,
    type: 'flight',
    provider: 'TAP',
    confirmation_code: 'XY12',
    starts_at: '2027-06-01T08:30:00Z',
    ends_at: null,
    start_place_id: 'p-s1',
    end_place_id: null,
    price_minor: null,
    currency: null,
    details: {},
    has_attachment: false,
    source: 'manual',
  })
}

interface Click {
  download: string
  href: string
}

/** Captures what a download link is asked to save, instead of navigating jsdom. */
function captureDownloads() {
  const clicks: Click[] = []
  const blobs: Blob[] = []
  const createObjectURL = vi.fn((blob: Blob) => {
    blobs.push(blob)
    return `blob:${blobs.length}`
  })
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicks.push({ download: this.download, href: this.href })
  })
  return { clicks, blobs, createObjectURL, revokeObjectURL }
}

async function openMenu() {
  await userEvent.click(await screen.findByRole('button', { name: 'Export' }))
  return screen.getByRole('menu')
}

/** The GPX file name the whole-trip item saves for a trip title. */
async function downloadName(title: string): Promise<string> {
  await seed(title)
  const { clicks } = captureDownloads()
  const { unmount } = await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
  await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (whole trip)' }))
  await waitFor(() => expect(clicks).toHaveLength(1))
  unmount()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  return clicks[0].download
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ExportMenu', () => {
  it('lists the whole-trip GPX and calendar items, and the day GPX only with a selected day', async () => {
    await seed()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    const menu = await openMenu()
    expect(within(menu).getByRole('menuitem', { name: 'GPX (whole trip)' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Add to calendar (.ics)' })).toBeInTheDocument()
    expect(within(menu).queryByRole('menuitem', { name: 'GPX (this day)' })).not.toBeInTheDocument()
  })

  it('shows the day GPX item when a day is selected', async () => {
    await seed()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId="d2" />)
    const menu = await openMenu()
    expect(within(menu).getByRole('menuitem', { name: 'GPX (this day)' })).toBeInTheDocument()
  })

  it('downloads the whole trip as GPX named after the trip title', async () => {
    await seed('Portugal')
    const { clicks, blobs } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (whole trip)' }))
    await waitFor(() => expect(clicks.map((c) => c.download)).toEqual(['Portugal.gpx']))
    await waitFor(() => expect(blobs).toHaveLength(1))
    expect(blobs[0].type).toBe('application/gpx+xml')
    const text = await blobs[0].text()
    expect(text).toContain('<wpt')
    expect(text).toContain('Sintra')
    expect(text).toContain('Evora')
  })

  it('downloads only the selected day as GPX with the day number in the name', async () => {
    await seed('Portugal')
    const { clicks, blobs } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId="d2" />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (this day)' }))
    await waitFor(() => expect(clicks.map((c) => c.download)).toEqual(['Portugal-day-2.gpx']))
    await waitFor(() => expect(blobs).toHaveLength(1))
    expect(blobs[0].type).toBe('application/gpx+xml')
    const text = await blobs[0].text()
    expect(text).toContain('Evora')
    expect(text).not.toContain('Sintra')
  })

  it('downloads the trip as an ICS calendar with the text/calendar type', async () => {
    await seed('Portugal')
    const { clicks, blobs } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Add to calendar (.ics)' }))
    await waitFor(() => expect(clicks.map((c) => c.download)).toEqual(['Portugal.ics']))
    await waitFor(() => expect(blobs).toHaveLength(1))
    expect(blobs[0].type).toBe('text/calendar')
    expect(await blobs[0].text()).toContain('BEGIN:VCALENDAR')
  })

  it('writes a booking from the trip origin in the origin place time zone', async () => {
    await seed('Portugal')
    await db.places.put({
      id: 'p-home', version: 1, deleted_at: null, name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT', timezone: 'Europe/Lisbon',
    })
    await db.trips.update(TRIP_ID, { origin_place_id: 'p-home' })
    await db.bookings.update('b1', { start_place_id: 'p-home', starts_at: '2027-07-01T10:00:00Z' })
    const { blobs } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Add to calendar (.ics)' }))
    await waitFor(() => expect(blobs).toHaveLength(1))
    expect(await blobs[0].text()).toContain('DTSTART;TZID=Europe/Lisbon:20270701T110000')
  })

  it('sanitises the file name and falls back to the catalog name for a blank title', async () => {
    await seed('Tour: Iberia/2027? "x"')
    const first = captureDownloads()
    const { unmount } = await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (whole trip)' }))
    await waitFor(() => expect(first.clicks.map((c) => c.download)).toEqual(['Tour-Iberia-2027-x.gpx']))
    unmount()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()

    await seed('   ')
    const second = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (whole trip)' }))
    await waitFor(() => expect(second.clicks.map((c) => c.download)).toEqual(['Trip.gpx']))
  })

  it('names files after Windows device names with a leading underscore', async () => {
    const names: string[] = []
    for (const title of ['CON', 'nul', 'COM1', 'lpt9 ', 'CON.old']) names.push(await downloadName(title))
    expect(names).toEqual(['_CON.gpx', '_nul.gpx', '_COM1.gpx', '_lpt9.gpx', '_CON.old.gpx'])
  })

  it('leaves names that only start with a device name alone', async () => {
    expect(await downloadName('CONNIE')).toBe('CONNIE.gpx')
  })

  it('drops trailing dots and spaces from the file name', async () => {
    expect(await downloadName('Portugal...')).toBe('Portugal.gpx')
    expect(await downloadName('Trip. ')).toBe('Trip.gpx')
    expect(await downloadName('...')).toBe('Trip.gpx')
  })

  it('caps the file stem at 80 characters and does not end it on a dash', async () => {
    expect(await downloadName('a'.repeat(100))).toBe(`${'a'.repeat(80)}.gpx`)
    expect(await downloadName('é'.repeat(100))).toBe(`${'é'.repeat(80)}.gpx`)
    expect(await downloadName(`${'a'.repeat(79)} bcd`)).toBe(`${'a'.repeat(79)}.gpx`)
  })

  it('keeps the device-name prefix inside the 80-character cap', async () => {
    expect(await downloadName(`CON.${'b'.repeat(100)}`)).toBe(`_CON.${'b'.repeat(75)}.gpx`)
  })

  it('revokes the object URL after the download starts', async () => {
    await seed()
    const { createObjectURL, revokeObjectURL } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Add to calendar (.ics)' }))
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:1'), { timeout: 3000 })
  })

  it('works for viewers', async () => {
    await seed('Portugal', 'viewer')
    const { clicks } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (whole trip)' }))
    await waitFor(() => expect(clicks.map((c) => c.download)).toEqual(['Portugal.gpx']))
  })

  it('works offline from the local store, without any network request', async () => {
    await seed('Portugal')
    const { clicks } = captureDownloads()
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Add to calendar (.ics)' }))
    await waitFor(() => expect(clicks.map((c) => c.download)).toEqual(['Portugal.ics']))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    await seed()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    const trigger = await screen.findByRole('button', { name: 'Export' })
    await userEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('shows German labels in German', async () => {
    await seed()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId="d1" />, { language: 'de' })
    await userEvent.click(await screen.findByRole('button', { name: 'Exportieren' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'GPX (ganze Reise)' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'GPX (dieser Tag)' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Zum Kalender hinzufügen (.ics)' })).toBeInTheDocument()
  })

  it('disables Add to calendar with a hint when nothing is dated', async () => {
    await seedItinerary(trip('Portugal', { start_date: null }), 'owner', days)
    const { clicks, createObjectURL } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    const menu = await openMenu()
    const calendar = within(menu).getByRole('menuitem', { name: 'Add to calendar (.ics)' })
    await waitFor(() => expect(calendar).toBeDisabled())
    const hint = screen.getByText('Nothing to add yet: set a start date or add a booking with a time.')
    expect(calendar).toHaveAttribute('aria-describedby', hint.id)
    await userEvent.click(calendar)
    expect(clicks).toHaveLength(0)
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('enables Add to calendar when only a booking has a time', async () => {
    await seedItinerary(trip('Portugal', { start_date: null }), 'owner', days)
    await db.bookings.put({
      id: 'b1',
      trip_id: TRIP_ID,
      version: 1,
      deleted_at: null,
      type: 'flight',
      provider: 'TAP',
      confirmation_code: null,
      starts_at: '2027-06-01T08:30:00Z',
      ends_at: null,
      start_place_id: null,
      end_place_id: null,
      price_minor: null,
      currency: null,
      details: {},
      has_attachment: false,
      source: 'manual',
    })
    const { clicks } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Add to calendar (.ics)' }))
    await waitFor(() => expect(clicks.map((c) => c.download)).toEqual(['Portugal.ics']))
  })

  it('hides the day GPX item when the selected day no longer exists', async () => {
    await seed()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId="gone" />)
    const menu = await openMenu()
    await waitFor(() => expect(within(menu).queryByRole('menuitem', { name: 'GPX (this day)' })).not.toBeInTheDocument())
    expect(within(menu).getByRole('menuitem', { name: 'GPX (whole trip)' })).toBeInTheDocument()
  })

  it('shows the no-events hint in German', async () => {
    await seedItinerary(trip('Portugal', { start_date: null }), 'owner', days)
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />, { language: 'de' })
    await userEvent.click(await screen.findByRole('button', { name: 'Exportieren' }))
    const menu = screen.getByRole('menu')
    await waitFor(() =>
      expect(within(menu).getByRole('menuitem', { name: 'Zum Kalender hinzufügen (.ics)' })).toBeDisabled(),
    )
    expect(
      screen.getByText(
        'Noch nichts zum Eintragen: Lege ein Startdatum fest oder füge eine Buchung mit Uhrzeit hinzu.',
      ),
    ).toBeInTheDocument()
  })
})

describe('ExportMenu origin', () => {
  async function seedOrigin(role: 'owner' | 'viewer') {
    await seedItinerary(trip('Portugal', { origin_place_id: 'home' }), role, days, [
      { origin_end: 'start', to_stop_id: 's1', from_stop_id: null, geometry: [[-8, 40], [-9, 38]], mode: 'drive' },
    ])
    await db.places.put({
      id: 'home', version: 1, deleted_at: null, name: 'Home Base', longitude: -8, latitude: 40, country_code: 'PT',
    } as never)
  }

  it('puts the origin and its legs into the GPX for a viewer', async () => {
    await seedOrigin('viewer')
    const { blobs } = captureDownloads()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (whole trip)' }))
    await waitFor(() => expect(blobs).toHaveLength(1))
    const text = await blobs[0].text()
    expect(text).toContain('<type>home</type>')
    expect(text).toContain('Home Base → Sintra')
  })

  it('puts the origin into the day GPX and the calendar while offline', async () => {
    await seedOrigin('owner')
    const { blobs } = captureDownloads()
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId="d1" />)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'GPX (this day)' }))
    await waitFor(() => expect(blobs).toHaveLength(1))
    expect(await blobs[0].text()).toContain('Home Base → Sintra')
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Add to calendar (.ics)' }))
    await waitFor(() => expect(blobs).toHaveLength(2))
    expect(await blobs[1].text()).toContain('DESCRIPTION:Start: Home Base')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('ExportMenu calendar subscription', () => {
  const SUBSCRIBE = 'Subscribe to calendar'

  it('shows the subscribe item to a viewer', async () => {
    await seed('Portugal', 'viewer')
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    const item = within(await openMenu()).getByRole('menuitem', { name: SUBSCRIBE })
    expect(item).toBeEnabled()
  })

  it('opens the subscribe sheet from the menu', async () => {
    await seed()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ active: false, created_at: null }))),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <ExportMenu tripId={TRIP_ID} selectedDayId={null} />
      </QueryClientProvider>,
    )
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: SUBSCRIBE }))
    expect(await screen.findByRole('dialog', { name: SUBSCRIBE })).toBeInTheDocument()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('hands over to the host when embedded', async () => {
    await seed()
    const onSubscribe = vi.fn()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} embedded={{ onDone: vi.fn(), onSubscribe }} />)
    await userEvent.click(await screen.findByRole('menuitem', { name: SUBSCRIBE }))
    expect(onSubscribe).toHaveBeenCalledTimes(1)
  })

  it('disables the subscribe item offline with a hint while the downloads stay enabled', async () => {
    await seed()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    const menu = await openMenu()
    const item = within(menu).getByRole('menuitem', { name: SUBSCRIBE })
    expect(item).toBeDisabled()
    const hint = screen.getByText('Subscribing to the calendar needs a connection.')
    expect(item).toHaveAttribute('aria-describedby', expect.stringContaining(hint.id))
    expect(within(menu).getByRole('menuitem', { name: 'GPX (whole trip)' })).toBeEnabled()
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Add to calendar (.ics)' })).toBeEnabled())
  })
})

describe('ExportMenu styles', () => {
  it('applies the item hover tint only on pointer devices', () => {
    const css = readFileSync(join(process.cwd(), 'src/features/export/export.css'), 'utf8')
    expect(css).toMatch(/@media \(hover: hover\)\s*\{\s*\.export-menu__item:hover\s*\{/)
    expect(css).not.toMatch(/(^|\n)\.export-menu__item:hover\s*\{/)
  })
})
