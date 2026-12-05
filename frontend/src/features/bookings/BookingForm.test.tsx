import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { type Member, membersQuery } from '../trips/members/api'
import { BookingForm } from './BookingForm'

const TRIP = '11111111-1111-4111-8111-111111111111'

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
  await db.clearAll()
})

function renderForm(onSubmit: (input: unknown) => void, initial?: Record<string, unknown>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <BookingForm
        tripId={TRIP}
        initial={initial}
        hideStop
        hideTravellers
        onSubmit={onSubmit}
      />
    </QueryClientProvider>,
  )
}

describe('BookingForm ferry details', () => {
  it('shows and submits the ferry route number', async () => {
    const onSubmit = vi.fn()
    renderForm(onSubmit)
    const user = userEvent.setup()

    await user.selectOptions(screen.getByLabelText('Type'), 'ferry')
    await user.type(screen.getByLabelText('Route number'), 'Route 7')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].details).toEqual({ route_number: 'Route 7' })
  })

  it('limits the ferry route number to 100 characters', async () => {
    renderForm(vi.fn(), { type: 'ferry', details: {} })

    expect(screen.getByLabelText('Route number')).toHaveAttribute('maxLength', '100')
  })

  it('shows the German route number label', async () => {
    await i18n.changeLanguage('de')
    renderForm(vi.fn(), { type: 'ferry', details: {} })

    expect(screen.getByLabelText('Routennummer')).toBeInTheDocument()
  })
})

describe('BookingForm traveller picker offline', () => {
  it('lists the stored trip members while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await db.setMeta(`members:${TRIP}`, [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} hideStop onSubmit={vi.fn()} />
      </QueryClientProvider>,
    )
    expect(await screen.findByLabelText('Bo')).toBeInTheDocument()
    expect(screen.getByLabelText('Ada')).toBeInTheDocument()
  })

  it('labels me You in the picker, from the stored user id', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await db.setMeta('userId', 'u1')
    await db.setMeta(`members:${TRIP}`, [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} hideStop onSubmit={vi.fn()} />
      </QueryClientProvider>,
    )
    expect(await screen.findByLabelText('You')).toBeInTheDocument()
    expect(screen.getByLabelText('Bo')).toBeInTheDocument()
    expect(screen.queryByLabelText('Ada')).toBeNull()
  })

  const STORED: Member[] = [
    { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
    { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
  ]
  const INITIAL = { type: 'train', provider: 'Renfe', details: {}, traveller_ids: ['u1', 'u9'] }

  function renderPicker(onSubmit: (input: unknown) => void) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} initial={INITIAL} hideStop onSubmit={onSubmit} />
      </QueryClientProvider>,
    )
  }

  it('keeps a traveller the stored list does not know when saving offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await db.setMeta(`members:${TRIP}`, STORED)
    const onSubmit = vi.fn()
    renderPicker(onSubmit)
    await screen.findByLabelText('Bo')
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u1', 'u9'])
  })

  it('keeps the unknown traveller when only one visible traveller changes offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await db.setMeta(`members:${TRIP}`, STORED)
    const onSubmit = vi.fn()
    renderPicker(onSubmit)
    await userEvent.click(await screen.findByLabelText('Ada'))
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u9'])
  })

  it('drops a traveller who is no longer a member when the list is fresh from the server', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(STORED))))
    const onSubmit = vi.fn()
    renderPicker(onSubmit)
    await screen.findByLabelText('Bo')
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u1'])
  })

  it('keeps an unknown traveller when the device went offline after fetching the list', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(membersQuery(TRIP).queryKey, STORED)
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const onSubmit = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} initial={INITIAL} hideStop onSubmit={onSubmit} />
      </QueryClientProvider>,
    )
    await screen.findByLabelText('Bo')
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u1', 'u9'])
    spy.mockRestore()
  })
})

describe('BookingForm time zone', () => {
  async function seedLisbonStop() {
    await db.trips.put({
      id: TRIP, version: 1, title: 'Trip', start_date: null, end_date: null, travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z',
      updated_at: '2026-11-09T10:00:00Z', deleted_at: null,
    })
    await db.days.put({ id: 'd1', version: 1, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null, deleted_at: null })
    await db.places.put({
      id: 'p-lis', version: 1, name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT', timezone: 'Europe/Lisbon', deleted_at: null,
    })
    await db.stops.put({
      id: 's1', version: 1, day_id: 'd1', position: 0, place_id: 'p-lis', kind: 'sight', planned_arrival: null, planned_departure: null,
      duration_minutes: null, notes: null, source: 'manual', deleted_at: null,
    })
  }

  function renderWithStop(onSubmit: (input: unknown) => void, initial?: Record<string, unknown>) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} initial={initial} hideTravellers onSubmit={onSubmit} />
      </QueryClientProvider>,
    )
  }

  it('stores the time in the zone of the linked stop place, not the device zone', async () => {
    await seedLisbonStop()
    const onSubmit = vi.fn()
    renderWithStop(onSubmit)
    const user = userEvent.setup()

    await screen.findByRole('option', { name: /Day 1/ }, { timeout: 5000 })
    await user.selectOptions(screen.getByLabelText('Linked stop'), 's1')
    await user.type(screen.getByLabelText('Starts'), '2026-07-10T10:00')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    const input = onSubmit.mock.calls[0][0]
    expect(input.starts_at).toBe('2026-07-10T09:00:00.000Z')
    expect(input.timezone).toBe('Europe/Lisbon')
    expect(screen.queryByLabelText('Time zone')).not.toBeInTheDocument()
    expect(screen.getByText(/Europe\/Lisbon/)).toBeInTheDocument()
  })

  it('offers a zone picker defaulting to the device zone without a linked place', async () => {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone
    const onSubmit = vi.fn()
    renderForm(onSubmit)
    const user = userEvent.setup()

    expect(screen.getByLabelText('Time zone')).toHaveValue(device)
    await user.selectOptions(screen.getByLabelText('Time zone'), 'Asia/Tokyo')
    await user.type(screen.getByLabelText('Starts'), '2026-07-10T10:00')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0]).toMatchObject({ starts_at: '2026-07-10T01:00:00.000Z', timezone: 'Asia/Tokyo' })
  })

  it('keeps the stored zone of an existing booking on edit', async () => {
    const onSubmit = vi.fn()
    renderForm(onSubmit, { id: 'b1', type: 'other', timezone: 'Asia/Tokyo', starts_at: '2026-07-10T01:00:00Z', details: {} })
    const user = userEvent.setup()

    expect(screen.getByLabelText('Starts')).toHaveValue('2026-07-10T10:00')
    expect(screen.getByLabelText('Time zone')).toHaveValue('Asia/Tokyo')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0]).toMatchObject({ starts_at: '2026-07-10T01:00:00.000Z', timezone: 'Asia/Tokyo' })
  })

  it('shows the arrival in the end place zone on edit and re-saves the same instants', async () => {
    await db.places.bulkPut([
      { id: 'p-ber', version: 1, name: 'Berlin', longitude: 13, latitude: 52, country_code: 'DE', timezone: 'Europe/Berlin', deleted_at: null },
      { id: 'p-nyc', version: 1, name: 'New York', longitude: -74, latitude: 40, country_code: 'US', timezone: 'America/New_York', deleted_at: null },
    ])
    const onSubmit = vi.fn()
    renderForm(onSubmit, {
      id: 'b1', type: 'flight', start_place_id: 'p-ber', end_place_id: 'p-nyc', timezone: 'Europe/Berlin',
      starts_at: '2026-07-10T08:00:00Z', ends_at: '2026-07-10T16:00:00Z', details: { flight_number: 'LH400' },
    })
    const user = userEvent.setup()

    await waitFor(() => expect(screen.getByLabelText('Ends')).toHaveValue('2026-07-10T12:00'))
    expect(screen.getByLabelText('Starts')).toHaveValue('2026-07-10T10:00')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0]).toMatchObject({ starts_at: '2026-07-10T08:00:00.000Z', ends_at: '2026-07-10T16:00:00.000Z' })
  })

  it('reads the end time in the zone of the end place', async () => {
    await db.places.bulkPut([
      { id: 'p-ber', version: 1, name: 'Berlin', longitude: 13, latitude: 52, country_code: 'DE', timezone: 'Europe/Berlin', deleted_at: null },
      { id: 'p-nyc', version: 1, name: 'New York', longitude: -74, latitude: 40, country_code: 'US', timezone: 'America/New_York', deleted_at: null },
    ])
    const onSubmit = vi.fn()
    renderForm(onSubmit, { type: 'flight', start_place_id: 'p-ber', end_place_id: 'p-nyc', details: { flight_number: 'LH400' } })
    const user = userEvent.setup()

    await user.type(await screen.findByLabelText('Starts'), '2026-07-10T10:00')
    await user.type(screen.getByLabelText('Ends'), '2026-07-10T12:00')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      starts_at: '2026-07-10T08:00:00.000Z',
      ends_at: '2026-07-10T16:00:00.000Z',
      timezone: 'Europe/Berlin',
    })
  })

  it('shows and saves the start place zone when the stored zone differs', async () => {
    await db.places.put({ id: 'p-lis', version: 1, name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT', timezone: 'Europe/Lisbon', deleted_at: null })
    const onSubmit = vi.fn()
    renderForm(onSubmit, { id: 'b1', type: 'other', start_place_id: 'p-lis', timezone: 'Europe/Berlin', starts_at: '2026-07-10T08:00:00Z', details: {} })
    await waitFor(() => expect(screen.getByLabelText('Starts')).toHaveValue('2026-07-10T09:00'))
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ starts_at: '2026-07-10T08:00:00.000Z', timezone: 'Europe/Lisbon' })
  })
})

describe('BookingForm transport note', () => {
  const MARKER = 'Estimated times, replace them with your booking.'

  it.each(['flight', 'train', 'bus', 'ferry'])('shows the stored note of a %s and keeps it on save', async (type) => {
    const onSubmit = vi.fn()
    renderForm(onSubmit, {
      type,
      details: { note: MARKER, ...(type === 'flight' ? { flight_number: 'LH1' } : {}) },
    })

    expect(screen.getByLabelText('Note')).toHaveValue(MARKER)
    expect(screen.queryByText(/unsaved|not saved/i)).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0].details.note).toBe(MARKER)
  })

  it('saves a changed note', async () => {
    const onSubmit = vi.fn()
    renderForm(onSubmit, { type: 'train', details: { note: MARKER } })
    const user = userEvent.setup()

    await user.clear(screen.getByLabelText('Note'))
    await user.type(screen.getByLabelText('Note'), 'Confirmed')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0].details.note).toBe('Confirmed')
  })
})

describe('BookingForm numberless flight', () => {
  it('saves an edited flight that has no flight number', async () => {
    const onSubmit = vi.fn()
    renderForm(onSubmit, { id: 'b1', type: 'flight', details: { note: 'x' } })

    await userEvent.setup().click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].details).toEqual({ note: 'x' })
  })

  it('still requires a flight number for a new flight', async () => {
    const onSubmit = vi.fn()
    renderForm(onSubmit, { type: 'flight', details: {} })

    await userEvent.setup().click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit).not.toHaveBeenCalled()
  })
})
