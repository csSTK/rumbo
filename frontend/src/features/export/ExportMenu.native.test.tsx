import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { seedItinerary } from '../trips/testSeed'
import { ExportMenu } from './ExportMenu'

const native = vi.hoisted(() => ({ value: true }))
const share = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../shared/native/platform', () => ({ isNative: () => native.value }))
vi.mock('../../shared/native/shareFile', () => ({ shareFile: share }))

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

async function seed() {
  await seedItinerary(
    {
      id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-02', travel_style: 'road_trip',
      vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
      daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
    },
    'owner',
    [
      {
        id: 'd1', trip_id: TRIP_ID, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1,
        stops: [
          {
            id: 's1', position: 0, place_id: 'p-s1',
            place: { id: 'p-s1', name: 'Sintra', longitude: -9.3, latitude: 38.8, country_code: 'PT' },
            kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
          },
        ],
      },
    ],
  )
  await db.bookings.put({
    id: 'b1', trip_id: TRIP_ID, version: 1, deleted_at: null, type: 'flight', provider: 'TAP', confirmation_code: 'XY12',
    starts_at: '2027-06-01T08:30:00Z', ends_at: null, start_place_id: 'p-s1', end_place_id: null,
  } as never)
}

beforeEach(() => {
  native.value = true
  share.mockClear()
})
afterEach(() => vi.restoreAllMocks())

async function pick(name: string) {
  await userEvent.click(await screen.findByRole('button', { name: 'Export' }))
  await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name }))
}

describe('ExportMenu on the native apps', () => {
  it('shares the GPX file through the bridge instead of an anchor download', async () => {
    await seed()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId="d1" />)
    await pick('GPX (whole trip)')
    await waitFor(() => expect(share).toHaveBeenCalledOnce())
    const file = (share.mock.calls[0] as unknown as [{ name: string; mimeType: string; blob: Blob }])[0]
    expect(file.name).toBe('Portugal.gpx')
    expect(file.mimeType).toBe('application/gpx+xml')
    expect(await file.blob.text()).toContain('Sintra')
    expect(click).not.toHaveBeenCalled()
  })

  it('shares the day GPX and the calendar file', async () => {
    await seed()
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId="d1" />)
    await pick('GPX (this day)')
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1))
    await pick('Add to calendar (.ics)')
    await waitFor(() => expect(share).toHaveBeenCalledTimes(2))
    const names = share.mock.calls.map((c) => (c as unknown as [{ name: string }])[0].name)
    expect(names).toEqual(['Portugal-day-1.gpx', 'Portugal.ics'])
  })
})

describe('ExportMenu failures and busy state', () => {
  it('shows an alert and keeps the menu open when the hand-over fails', async () => {
    await seed()
    share.mockRejectedValueOnce(new Error('nope'))
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await pick('GPX (whole trip)')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not hand the file over. Try again.')
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })

  it('disables the items while a file is handed over and closes the menu after success', async () => {
    await seed()
    let finish: () => void = () => undefined
    share.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined) }))
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await pick('GPX (whole trip)')
    const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'GPX (whole trip)' })
    await waitFor(() => expect(item).toBeDisabled())
    expect(item).toHaveAttribute('aria-busy', 'true')
    await waitFor(() => expect(share).toHaveBeenCalledOnce())
    finish()
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(share).toHaveBeenCalledOnce()
  })
})

describe('ExportMenu in the browser', () => {
  it('still downloads through an anchor and never uses the bridge', async () => {
    native.value = false
    await seed()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:1', revokeObjectURL: () => undefined }))
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    await renderWithI18n(<ExportMenu tripId={TRIP_ID} selectedDayId={null} />)
    await pick('GPX (whole trip)')
    await waitFor(() => expect(click).toHaveBeenCalledOnce())
    expect(share).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
