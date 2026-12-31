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

describe('BookingForm place for accommodation', () => {
  const HOTEL = { id: 'p-hotel', name: 'Hotel Alfama', longitude: -9.13, latitude: 38.71, address: 'Rua 1, Lisbon', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'hotel', kind: 'hotel' }

  async function seedTrip(style = 'road_trip') {
    await db.setMeta('cursor', 'c0')
    await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'Portugal', travel_style: style, destination_place_id: 'p-lisbon', start_date: null, end_date: null } as never)
    await db.places.put({ id: 'p-lisbon', version: 1, deleted_at: null, name: 'Lisbon', longitude: -9.14, latitude: 38.72, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city', bbox: [-9.3, 38.6, -9.0, 38.8] } as never)
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  }

  /** The search input, once the trip's destination (the search centre) has loaded. */
  async function enabledPlace() {
    const input = await screen.findByLabelText('Place')
    await waitFor(() => expect(input).toBeEnabled())
    return input
  }

  function stubSearch() {
    const fetchMock = vi.fn((url: string) => Promise.resolve(Response.json(url.startsWith('/api/places/accommodation') ? [HOTEL] : [])))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('stores the picked hotel as the booking place and caches it', async () => {
    await seedTrip()
    stubSearch()
    const onSubmit = vi.fn()
    renderForm(onSubmit)
    const user = userEvent.setup()

    await user.type(await enabledPlace(), 'Alfama')
    await user.click(await screen.findByRole('button', { name: 'Hotel AlfamaHotel · Rua 1, Lisbon' }))
    expect(screen.getByText('Hotel Alfama')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0].start_place_id).toBe('p-hotel')
    expect(onSubmit.mock.calls[0][0].timezone).toBe('Europe/Lisbon')
    expect((await db.places.get('p-hotel'))?.name).toBe('Hotel Alfama')
  })

  it('biases the search to the destination area on city trips only', async () => {
    await seedTrip('city_trip')
    const fetchMock = stubSearch()
    renderForm(vi.fn())
    await userEvent.type(await enabledPlace(), 'Alfama')
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('bbox=-9.3'))).toBe(true))
    expect(String(fetchMock.mock.calls.find(([u]) => String(u).includes('accommodation'))?.[0])).toContain('near=-9.14%2C38.72')
  })

  it('shows no place field for other booking types', async () => {
    await seedTrip()
    renderForm(vi.fn(), { type: 'train', details: {} })
    expect(screen.queryByLabelText('Place')).toBeNull()
  })

  it('does not send a place for an untouched transport booking, so its places stay', async () => {
    await seedTrip()
    const onSubmit = vi.fn()
    renderForm(onSubmit, { type: 'train', details: {}, start_place_id: 'p-a', end_place_id: 'p-b' })
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('start_place_id')
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('end_place_id')
  })

  it('shows the stored place offline and keeps it unless it is removed', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await seedTrip()
    await db.places.put({ id: 'p-h', version: 1, deleted_at: null, name: 'Stored Hotel', longitude: 1, latitude: 2, address: null, country_code: 'PT', timezone: null, category: 'hotel' } as never)
    const onSubmit = vi.fn()
    renderForm(onSubmit, { type: 'accommodation', details: {}, start_place_id: 'p-h' })
    expect(await screen.findByText('Stored Hotel')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('start_place_id')

    await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[1][0].start_place_id).toBeNull()
  })

  it('shows the German labels', async () => {
    await i18n.changeLanguage('de')
    await seedTrip()
    renderForm(vi.fn())
    expect(await screen.findByLabelText('Ort')).toBeInTheDocument()
  })
})

describe('BookingForm place search anchor', () => {
  it('searches near the stay of the day the booking starts on', async () => {
    await db.setMeta('cursor', 'c0')
    await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'T', travel_style: 'road_trip', destination_place_id: null, start_date: '2026-12-01', end_date: '2026-12-04' } as never)
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    const pl = (id: string, lon: number) => ({ id, version: 1, deleted_at: null, name: id, longitude: lon, latitude: 40, address: null, country_code: 'PT', timezone: null, category: 'city' })
    await db.places.bulkPut([pl('p-a', 1), pl('p-b', 2)] as never[])
    await db.stays.bulkPut([
      { id: 'A', version: 1, trip_id: TRIP, place_id: 'p-a', position: 0, nights: 2, notes: null, deleted_at: null },
      { id: 'B', version: 1, trip_id: TRIP, place_id: 'p-b', position: 1, nights: 2, notes: null, deleted_at: null },
    ] as never[])
    for (const [i, st] of ['A', 'A', 'B', 'B'].entries()) {
      await db.days.put({ id: `d${i}`, version: 1, deleted_at: null, trip_id: TRIP, position: i, title: null, notes: null, overnight_stop_id: null, stay_id: st, lodging_id: null } as never)
    }
    const fetchMock = vi.fn((_url: string) => Promise.resolve(Response.json([])))
    vi.stubGlobal('fetch', fetchMock)
    renderForm(vi.fn(), { type: 'accommodation', details: {}, starts_at: '2026-12-03T15:00:00Z', timezone: 'UTC' })
    const input = await screen.findByLabelText('Place')
    await waitFor(() => expect(input).toBeEnabled())
    await userEvent.type(input, 'Alfama')
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('accommodation'))).toBe(true))
    expect(String(fetchMock.mock.calls.find(([u]) => String(u).includes('accommodation'))?.[0])).toContain('near=2%2C40')
  })
})

describe('BookingForm From and To for transport', () => {
  const LIS = { id: 'p-lis', name: 'Lisboa Santa Apolonia', longitude: -9.12, latitude: 38.71, address: 'Lisboa', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'station' }
  const POR = { id: 'p-por', name: 'Porto Campanha', longitude: -8.58, latitude: 41.15, address: 'Porto', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'station' }

  it('stores the picked From and To of a train and caches both places', async () => {
    await db.setMeta('cursor', 'c0')
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(Response.json(String(url).includes('Lis') ? [LIS] : [POR]))))
    const onSubmit = vi.fn()
    renderForm(onSubmit, { type: 'train', details: { train_number: 'IC 521' } })
    const user = userEvent.setup()

    await user.type(screen.getByLabelText('From'), 'Lis')
    await user.click(await screen.findByRole('button', { name: /Lisboa Santa Apolonia/ }))
    await user.type(screen.getByLabelText('To'), 'Por')
    await user.click(await screen.findByRole('button', { name: /Porto Campanha/ }))
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit.mock.calls[0][0]).toMatchObject({ start_place_id: 'p-lis', end_place_id: 'p-por', timezone: 'Europe/Lisbon' })
    await waitFor(async () => expect((await db.places.get('p-por'))?.name).toBe('Porto Campanha'))
  })

  it('shows the stored From and To and clears one when changed', async () => {
    await db.places.bulkPut([
      { id: 'p-a', version: 1, name: 'Lisboa', longitude: 0, latitude: 0, country_code: 'PT', timezone: 'Europe/Lisbon', deleted_at: null },
      { id: 'p-b', version: 1, name: 'Porto', longitude: 0, latitude: 0, country_code: 'PT', timezone: 'Europe/Lisbon', deleted_at: null },
    ])
    const onSubmit = vi.fn()
    renderForm(onSubmit, { type: 'train', details: {}, start_place_id: 'p-a', end_place_id: 'p-b' })
    expect(await screen.findByText('Lisboa')).toBeInTheDocument()
    expect(screen.getByText('Porto')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Change To' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ end_place_id: null })
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('start_place_id')
  })

  it('styles From and To with the booking form classes, not the sheet ones', async () => {
    renderForm(vi.fn(), { type: 'train', details: {} })
    const input = screen.getByLabelText('From')
    expect(input).toHaveClass('booking-form__place-input')
    expect(input.className).not.toContain('sheet__')
    expect(input.parentElement).toHaveClass('booking-form__place')
  })

  it('shows no From and To for an accommodation', async () => {
    renderForm(vi.fn(), { type: 'accommodation', details: {} })
    expect(screen.queryByLabelText('From')).toBeNull()
  })
})

describe('BookingForm Starts and Ends layout', () => {
  it('stacks Starts and Ends one per row so date and time stay readable', () => {
    renderForm(vi.fn())
    const starts = screen.getByLabelText('Starts')
    const ends = screen.getByLabelText('Ends')
    const row = starts.closest('.booking-form__row')
    expect(row).toBe(ends.closest('.booking-form__row'))
    expect(row).toHaveClass('booking-form__row--stacked')
  })
})

describe('BookingForm accommodation search area on city trips', () => {
  const NEAR = { id: 'p-near', name: 'Hotel Near', longitude: -9.13, latitude: 38.71, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'hotel', kind: 'hotel' }
  const FAR = { ...NEAR, id: 'p-far', name: 'Hotel Cascais Far', longitude: -9.42, latitude: 38.7 }

  async function seed(style: string) {
    await db.setMeta('cursor', 'c0')
    await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'Portugal', travel_style: style, destination_place_id: 'p-lisbon', start_date: null, end_date: null } as never)
    // A neighbourhood-sized box (about 0.5 x 0.8 km).
    await db.places.put({ id: 'p-lisbon', version: 1, deleted_at: null, name: 'Alfama', longitude: -9.14, latitude: 38.72, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'suburb', bbox: [-9.142, 38.716, -9.137, 38.723] } as never)
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  }
  const accommodation = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map(([u]) => new URL(String(u), 'http://x')).filter((u) => u.pathname === '/api/places/accommodation')
  const box = (u: URL) => u.searchParams.get('bbox')?.split(',').map(Number)

  async function search(text: string) {
    const input = await screen.findByLabelText('Place')
    await waitFor(() => expect(input).toBeEnabled())
    await userEvent.type(input, text)
  }

  it('grows a neighbourhood-sized box to a city-sized area', async () => {
    await seed('city_trip')
    const fetchMock = vi.fn(() => Promise.resolve(Response.json([NEAR])))
    vi.stubGlobal('fetch', fetchMock)
    renderForm(vi.fn())
    await search('Near')
    await waitFor(() => expect(accommodation(fetchMock).length).toBeGreaterThan(0))
    const [w, , e] = box(accommodation(fetchMock)[0])!
    expect((e - w) * 111.32 * Math.cos((38.7 * Math.PI) / 180)).toBeGreaterThan(15)
  })

  it('finds a hotel outside the area by searching further away', async () => {
    await seed('city_trip')
    const fetchMock = vi.fn((url: string) => Promise.resolve(Response.json(new URL(url, 'http://x').searchParams.has('bbox') ? [NEAR] : [NEAR, FAR])))
    vi.stubGlobal('fetch', fetchMock)
    renderForm(vi.fn())
    await search('Hotel')
    await userEvent.click(await screen.findByRole('button', { name: 'Search further away' }))
    expect(screen.getByLabelText('Place')).toHaveFocus()
    expect(await screen.findByRole('button', { name: /Hotel Cascais Far/ })).toBeInTheDocument()
    expect(accommodation(fetchMock).some((u) => !u.searchParams.has('bbox'))).toBe(true)
  })

  it('searches further away by itself when the area has nothing', async () => {
    await seed('city_trip')
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(Response.json(new URL(url, 'http://x').searchParams.has('bbox') ? [] : [FAR]))))
    renderForm(vi.fn())
    await search('Cascais')
    expect(await screen.findByRole('button', { name: /Hotel Cascais Far/ })).toBeInTheDocument()
    expect(screen.getByText('Nothing found in this area. Showing results from further away.')).toBeInTheDocument()
  })

  it('has no area and no further-away button on road trips', async () => {
    await seed('road_trip')
    const fetchMock = vi.fn(() => Promise.resolve(Response.json([NEAR])))
    vi.stubGlobal('fetch', fetchMock)
    renderForm(vi.fn())
    await search('Near')
    await screen.findByRole('button', { name: /Hotel Near/ })
    expect(accommodation(fetchMock).every((u) => !u.searchParams.has('bbox'))).toBe(true)
    expect(screen.queryByRole('button', { name: 'Search further away' })).not.toBeInTheDocument()
  })
})
