import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Day, Leg } from '../trips/api'
import { i18n } from '../../shared/i18n'
import { PoiSearch } from './PoiSearch'

afterEach(async () => {
  await i18n.changeLanguage('en')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const stopOf = (id: string, name: string, lng: number, lat: number, position: number) => ({
  id,
  day_id: 'd1',
  position,
  place_id: `p-${id}`,
  place: { id: `p-${id}`, name, longitude: lng, latitude: lat, country_code: 'PT', timezone: null },
  kind: 'sight',
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: 'manual',
  version: 1,
})

const day = (id: string, position: number, stops: ReturnType<typeof stopOf>[]): Day => ({
  id,
  trip_id: 'trip-1',
  position,
  title: null,
  notes: null,
  overnight_stop_id: null,
  version: 1,
  stops,
})

const d1 = day('d1', 0, [stopOf('s1', 'Lisbon', -9.1, 38.7, 0), stopOf('s2', 'Sintra', -9.4, 38.8, 1)])
const d2 = day('d2', 1, [])

const routed: Leg = {
  id: 'leg-1',
  from_stop_id: 's1',
  to_stop_id: 's2',
  status: 'computed',
  mode: 'drive',
  distance_m: 30000,
  duration_s: 1800,
  geometry: [[-9.1, 38.7], [-9.4, 38.8]],
  toll_countries: [],
}

const charger = {
  id: 'poi-1',
  name: 'Ionity Sintra',
  longitude: -9.3,
  latitude: 38.79,
  address: null,
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'charging',
  opening_hours: 'Mo-Su 00:00-24:00',
  details: { capacity: '8' },
}

function stubApi(pois: unknown[] = [charger]) {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      urls.push(url)
      return Promise.resolve(Response.json(pois))
    }),
  )
  return urls
}

function stubApiFailure(status: number, detail: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ detail }, { status }))),
  )
}

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}

function renderSearch(props: Partial<React.ComponentProps<typeof PoiSearch>> = {}) {
  const onAdd = vi.fn()
  const onMarkers = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <PoiSearch
        tripId="trip-1"
        days={[d1, d2]}
        selected={d1}
        legs={[routed]}
        canEdit
        onAdd={onAdd}
        onMarkers={onMarkers}
        {...props}
      />
    </QueryClientProvider>,
  )
  return { onAdd, onMarkers }
}

describe('PoiSearch', () => {
  it('searches near the last stop of the day when a chip is pressed', async () => {
    const urls = stubApi()
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await waitFor(() =>
      expect(urls).toContain('/api/places/nearby?near=-9.4%2C38.8&category=charging'),
    )
    expect(screen.getByRole('button', { name: 'Chargers' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('sends one category parameter per pressed chip', async () => {
    const urls = stubApi()
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Campsites' }))
    await userEvent.click(screen.getByRole('button', { name: 'Fuel' }))
    await waitFor(() =>
      expect(urls).toContain('/api/places/nearby?near=-9.4%2C38.8&category=campsite&category=fuel'),
    )
  })

  it('searches along the chosen leg of the trip', async () => {
    const urls = stubApi()
    renderSearch()
    await userEvent.click(screen.getByRole('radio', { name: 'Along a leg' }))
    await userEvent.selectOptions(screen.getByLabelText('Leg'), 'leg-1')
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await waitFor(() => expect(urls).toContain('/api/trips/trip-1/pois?leg_id=leg-1&category=charging'))
  })

  it('shows results as a list and as map markers', async () => {
    stubApi()
    const { onMarkers } = renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    expect(await screen.findByRole('button', { name: 'Details for Ionity Sintra' })).toBeInTheDocument()
    await waitFor(() =>
      expect(onMarkers).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: 'poi-1', name: 'Ionity Sintra', lngLat: [-9.3, 38.79], poi: true }),
      ]),
    )
  })

  it('opens the same detail when the result marker is selected on the map', async () => {
    stubApi()
    const { onMarkers } = renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await screen.findByRole('button', { name: 'Details for Ionity Sintra' })
    await waitFor(() => expect(onMarkers.mock.calls.at(-1)![0]).toHaveLength(1))
    const marker = onMarkers.mock.calls.at(-1)![0][0]
    expect(marker.onSelect).toBeTypeOf('function')
    act(() => marker.onSelect())
    expect(screen.getByText('Mo-Su 00:00-24:00')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add as stop' })).toBeInTheDocument()
  })

  it('shows opening hours in the detail', async () => {
    stubApi()
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Ionity Sintra' }))
    expect(screen.getByText('Mo-Su 00:00-24:00')).toBeInTheDocument()
  })

  it('adds the POI to the chosen day with the category as kind', async () => {
    stubApi()
    const { onAdd } = renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Ionity Sintra' }))
    await userEvent.selectOptions(screen.getByLabelText('Add to'), 'd2')
    await userEvent.click(screen.getByRole('button', { name: 'Add as stop' }))
    expect(onAdd).toHaveBeenCalledWith('d2', expect.objectContaining({ id: 'poi-1' }), 'charging')
  })

  it('has no Add as stop for viewers', async () => {
    stubApi()
    renderSearch({ canEdit: false })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Ionity Sintra' }))
    expect(screen.queryByRole('button', { name: 'Add as stop' })).not.toBeInTheDocument()
  })

  it('disables the chips offline and says why', async () => {
    const urls = stubApi()
    setOnline(false)
    renderSearch()
    expect(screen.getByRole('button', { name: 'Chargers' })).toBeDisabled()
    expect(screen.getByText('Searching places needs a connection.')).toBeInTheDocument()
    expect(urls).toHaveLength(0)
  })

  it('clears the map markers when the search goes away', async () => {
    stubApi()
    const { onMarkers } = renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await screen.findByRole('button', { name: 'Details for Ionity Sintra' })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await waitFor(() => expect(onMarkers).toHaveBeenLastCalledWith([]))
    expect(within(document.body).queryByRole('button', { name: 'Details for Ionity Sintra' })).not.toBeInTheDocument()
  })

  it('gives each result one add button and a menu with Save to wishlist and Add to vote', async () => {
    stubApi()
    const onSaveToWishlist = vi.fn()
    const onAddToVote = vi.fn()
    const { onAdd } = renderSearch({ onSaveToWishlist, onAddToVote })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await screen.findByRole('button', { name: 'Details for Ionity Sintra' })
    expect(screen.queryByRole('button', { name: /^(?:Save (.+ )?to wishlist|Add to vote)$/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Ionity Sintra' }))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Save to wishlist', 'Add to vote'])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Add to vote' }))
    expect(onAddToVote).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add Ionity Sintra as stop' }))
    expect(onAdd).toHaveBeenCalledWith('d1', expect.objectContaining({ id: 'poi-1' }), 'charging')
  })

  async function saveFromMenu(save: () => Promise<'saved' | 'already'>) {
    stubApi()
    renderSearch({ onSaveToWishlist: save })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Ionity Sintra' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
  }

  it('confirms a result saved to the wishlist and clears the status on a new chip', async () => {
    await saveFromMenu(() => Promise.resolve('saved'))
    expect(await screen.findByRole('status')).toHaveTextContent('Ionity Sintra saved to the wishlist.')
    await userEvent.click(screen.getByRole('button', { name: 'Campsites' }))
    expect(screen.queryByText('Ionity Sintra saved to the wishlist.')).not.toBeInTheDocument()
  })

  it('says a result is already on the wishlist for a duplicate', async () => {
    await saveFromMenu(() => Promise.resolve('already'))
    expect(await screen.findByRole('status')).toHaveTextContent('Ionity Sintra is already on the wishlist.')
  })

  it('shows a translated error when saving a result to the wishlist fails', async () => {
    await saveFromMenu(() => Promise.reject(new Error('forbidden')))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save Ionity Sintra to the wishlist.')
    expect(screen.queryByText(/saved to the wishlist/)).not.toBeInTheDocument()
  })

  it('shows no status when a save resolves after the chips changed', async () => {
    let resolve: (v: 'saved') => void = () => {}
    await saveFromMenu(() => new Promise<'saved'>((r) => (resolve = r)))
    await userEvent.click(screen.getByRole('button', { name: 'Campsites' }))
    resolve('saved')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByText(/wishlist/)).not.toBeInTheDocument()
  })

  it('saves the opened result from the detail view and reports a failure', async () => {
    stubApi()
    const save = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce('saved')
    renderSearch({ onSaveToWishlist: save })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Ionity Sintra' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save Ionity Sintra to wishlist' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save Ionity Sintra to the wishlist.')
    await userEvent.click(screen.getByRole('button', { name: 'Save Ionity Sintra to wishlist' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Ionity Sintra saved to the wishlist.')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows an added result as added and does not add it twice', async () => {
    stubApi()
    const { onAdd } = renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Add Ionity Sintra as stop' }))
    const added = screen.getByRole('button', { name: 'Ionity Sintra is added' })
    expect(added).toBeDisabled()
    await userEvent.click(added)
    expect(onAdd).toHaveBeenCalledTimes(1)
  })

  it('has no add button or menu for viewers in the result list', async () => {
    stubApi()
    renderSearch({ canEdit: false, onAddToVote: vi.fn(), onSaveToWishlist: vi.fn() })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await screen.findByRole('button', { name: 'Details for Ionity Sintra' })
    expect(screen.queryByRole('button', { name: /Add Ionity|More actions/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Save to wishlist' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add to vote' })).not.toBeInTheDocument()
  })

  it('offers Add to vote in the details of a result for editors', async () => {
    stubApi()
    const onAddToVote = vi.fn()
    renderSearch({ onAddToVote })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Ionity Sintra' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add to vote' }))
    expect(onAddToVote).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-1', name: 'Ionity Sintra' }))
  })

  it('has no Add to vote for viewers', async () => {
    stubApi()
    renderSearch({ onAddToVote: vi.fn(), canEdit: false })
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Ionity Sintra' }))
    expect(screen.queryByRole('button', { name: 'Add to vote' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More actions for Ionity Sintra' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add to vote' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Save to wishlist' })).not.toBeInTheDocument()
  })

  it('tells the user to wait a minute when the search is rate limited (429)', async () => {
    stubApiFailure(429, 'Too many POI searches')
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/try again in a minute/i)
  })

  it('shows a place-search message for a provider failure (502)', async () => {
    stubApiFailure(502, 'POI search failed')
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not load places/i)
    expect(alert).not.toHaveTextContent(/try again in a minute/i)
  })

  it('shows the place-search message when the network is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not load places/i)
    expect(alert).not.toHaveTextContent(/try again in a minute/i)
  })
})

describe('PoiSearch chip debounce', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends one request for a quick burst of chip toggles and shows the pressed chips at once', async () => {
    vi.useFakeTimers()
    const urls = stubApi()
    renderSearch()
    const campsites = screen.getByRole('button', { name: 'Campsites' })
    const fuel = screen.getByRole('button', { name: 'Fuel' })
    const chargers = screen.getByRole('button', { name: 'Chargers' })
    fireEvent.click(campsites)
    fireEvent.click(fuel)
    fireEvent.click(chargers)
    expect(chargers).toHaveAttribute('aria-pressed', 'true')
    expect(fuel).toHaveAttribute('aria-pressed', 'true')
    await act(() => vi.advanceTimersByTimeAsync(1000))
    vi.useRealTimers()
    await waitFor(() => expect(urls).toHaveLength(1))
    expect(urls[0]).toBe('/api/places/nearby?near=-9.4%2C38.8&category=campsite&category=fuel&category=charging')
  })
})

describe('PoiSearch loading and retry', () => {
  it('shows a spinner while searching', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Loading…')
  })

  it('refetches when Retry is pressed after a failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ detail: 'POI search failed' }, { status: 502 }))
      .mockResolvedValue(Response.json([]))
    vi.stubGlobal('fetch', fetchMock)
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: 'Chargers' }))
    await screen.findByRole('alert')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })
})

const parking = (services: unknown) => ({
  id: 'poi-p',
  name: 'Stellplatz Seeblick',
  longitude: -9.3,
  latitude: 38.79,
  address: null,
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'overnight_parking',
  opening_hours: null,
  details: {},
  services,
})

const allNull = {
  water: null,
  dump_grey: null,
  dump_black: null,
  power: null,
  toilets: null,
  showers: null,
  fee: null,
  max_stay: null,
  website: null,
}

async function openParking(services: unknown) {
  stubApi([parking(services)])
  const view = renderSearch({ vehicleProfile: 'camper' })
  await userEvent.click(screen.getByRole('button', { name: 'Overnight parking' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Details for Stellplatz Seeblick' }))
  return view
}

describe('PoiSearch for camper trips', () => {
  it('shows the Overnight parking and Dump station chips for a camper trip', () => {
    stubApi()
    renderSearch({ vehicleProfile: 'camper' })
    for (const name of ['Campsites', 'Overnight parking', 'Dump station', 'Fuel', 'Chargers']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
  })

  it.each(['car', 'ev', 'motorbike', null, undefined] as const)(
    'hides the camper chips for profile %s',
    (vehicleProfile) => {
      stubApi()
      renderSearch({ vehicleProfile })
      expect(screen.getByRole('button', { name: 'Campsites' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Overnight parking' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Dump station' })).not.toBeInTheDocument()
    },
  )

  it('requests the new categories near the last stop', async () => {
    const urls = stubApi()
    renderSearch({ vehicleProfile: 'camper' })
    await userEvent.click(screen.getByRole('button', { name: 'Overnight parking' }))
    await userEvent.click(screen.getByRole('button', { name: 'Dump station' }))
    await waitFor(() =>
      expect(urls).toContain(
        '/api/places/nearby?near=-9.4%2C38.8&category=overnight_parking&category=dump_station',
      ),
    )
  })

  it('requests the new categories along a leg', async () => {
    const urls = stubApi()
    renderSearch({ vehicleProfile: 'camper' })
    await userEvent.click(screen.getByRole('radio', { name: 'Along a leg' }))
    await userEvent.selectOptions(screen.getByLabelText('Leg'), 'leg-1')
    await userEvent.click(screen.getByRole('button', { name: 'Dump station' }))
    await waitFor(() =>
      expect(urls).toContain('/api/trips/trip-1/pois?leg_id=leg-1&category=dump_station'),
    )
  })

  it('renders true and false services with explicit wording', async () => {
    await openParking({
      ...allNull,
      water: true,
      power: false,
      dump_grey: true,
      toilets: false,
      fee: false,
      max_stay: '48h',
    })
    const list = screen.getByRole('list', { name: 'Services' })
    expect(within(list).getByText('Water: yes')).toBeInTheDocument()
    expect(within(list).getByText('Power: no')).toBeInTheDocument()
    expect(within(list).getByText('Grey water dump: yes')).toBeInTheDocument()
    expect(within(list).getByText('Toilets: no')).toBeInTheDocument()
    expect(within(list).getByText('Free')).toBeInTheDocument()
    expect(within(list).getByText('Max stay 48h')).toBeInTheDocument()
    expect(within(list).queryByText(/Showers/)).not.toBeInTheDocument()
    expect(within(list).queryByText(/Black water/)).not.toBeInTheDocument()
  })

  it('shows Fee when the fee is true', async () => {
    await openParking({ ...allNull, fee: true })
    expect(within(screen.getByRole('list', { name: 'Services' })).getByText('Fee')).toBeInTheDocument()
  })

  it('renders no services section when every field is null', async () => {
    await openParking(allNull)
    expect(screen.queryByRole('list', { name: 'Services' })).not.toBeInTheDocument()
  })

  it('renders no services section when services is null', async () => {
    await openParking(null)
    expect(screen.queryByRole('list', { name: 'Services' })).not.toBeInTheDocument()
  })

  it('links an http(s) website in a new tab with noopener noreferrer', async () => {
    await openParking({ ...allNull, website: 'https://example.com/park' })
    const link = screen.getByRole('link', { name: 'Website (opens in a new tab)' })
    expect(link).toHaveAttribute('href', 'https://example.com/park')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it.each(['javascript:alert(1)', 'ftp://example.com', 'data:text/html,x'])(
    'does not link the website %s',
    async (website) => {
      await openParking({ ...allNull, website })
      expect(screen.queryByRole('link', { name: 'Website' })).not.toBeInTheDocument()
    },
  )

  it('adds an overnight parking result with its category', async () => {
    const { onAdd } = await openParking({ ...allNull, water: true })
    await userEvent.click(screen.getByRole('button', { name: 'Add as stop' }))
    expect(onAdd).toHaveBeenCalledWith('d1', expect.objectContaining({ id: 'poi-p' }), 'overnight_parking')
  })
})

describe('PoiSearch Use as lodging', () => {
  const hotel = { id: 'l1', trip_id: 'trip-1', place_id: 'p-old', place: { id: 'p-old', name: 'Camping Alt' }, days: [], version: 1 }
  const d2lodged: Day = { ...d2, lodging_id: 'l1' }

  async function open(props: Partial<React.ComponentProps<typeof PoiSearch>> = {}, services: unknown = allNull) {
    stubApi([parking(services)])
    const onUseAsLodging = vi.fn().mockResolvedValue(true)
    const view = renderSearch({ vehicleProfile: 'camper', onUseAsLodging, ...props })
    await userEvent.click(screen.getByRole('button', { name: 'Overnight parking' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Stellplatz Seeblick' }))
    return { ...view, onUseAsLodging }
  }

  it('sets the result as the lodging of the chosen day', async () => {
    const { onUseAsLodging } = await open()
    await userEvent.selectOptions(screen.getByLabelText('Add to'), 'd2')
    await userEvent.click(screen.getByRole('button', { name: 'Use as lodging' }))
    expect(onUseAsLodging).toHaveBeenCalledWith('d2', expect.objectContaining({ id: 'poi-p' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Stellplatz Seeblick is now where you sleep on Day 2.')
  })

  it('asks before replacing the lodging of the day and writes nothing on cancel', async () => {
    const { onUseAsLodging } = await open({ days: [d1, d2lodged], lodgings: [hotel as never] })
    await userEvent.selectOptions(screen.getByLabelText('Add to'), 'd2')
    await userEvent.click(screen.getByRole('button', { name: 'Use as lodging' }))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Camping Alt')
    expect(onUseAsLodging).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onUseAsLodging).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('replaces the lodging after confirming', async () => {
    const { onUseAsLodging } = await open({ days: [d1, d2lodged], lodgings: [hotel as never] })
    await userEvent.selectOptions(screen.getByLabelText('Add to'), 'd2')
    await userEvent.click(screen.getByRole('button', { name: 'Use as lodging' }))
    await userEvent.click(screen.getByRole('button', { name: 'Replace lodging' }))
    expect(onUseAsLodging).toHaveBeenCalledWith('d2', expect.objectContaining({ id: 'poi-p' }))
  })

  it('shows an alert when the lodging could not be written', async () => {
    const { onUseAsLodging } = await open()
    onUseAsLodging.mockResolvedValue(false)
    await userEvent.click(screen.getByRole('button', { name: 'Use as lodging' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not set the lodging')
  })

  it('clears the lodging alert once Add as stop succeeds', async () => {
    const { onUseAsLodging, onAdd } = await open()
    onUseAsLodging.mockResolvedValue(false)
    await userEvent.click(screen.getByRole('button', { name: 'Use as lodging' }))
    await screen.findByRole('alert')
    await userEvent.click(screen.getByRole('button', { name: 'Add as stop' }))
    expect(onAdd).toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('writes once when the button is tapped twice quickly', async () => {
    let finish: (ok: boolean) => void = () => {}
    const { onUseAsLodging } = await open()
    onUseAsLodging.mockReturnValue(new Promise<boolean>((resolve) => (finish = resolve)))
    const button = screen.getByRole('button', { name: 'Use as lodging' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onUseAsLodging).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()
    await act(async () => finish(true))
    expect(await screen.findByRole('status')).toBeInTheDocument()
  })

  it('hides the button from viewers', async () => {
    await open({ canEdit: false })
    expect(screen.queryByRole('button', { name: 'Use as lodging' })).not.toBeInTheDocument()
  })

  it('hides the button on results that are not overnight parking', async () => {
    stubApi([{ ...parking(allNull), category: 'campsite' }])
    renderSearch({ vehicleProfile: 'camper', onUseAsLodging: vi.fn() })
    await userEvent.click(screen.getByRole('button', { name: 'Campsites' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Details for Stellplatz Seeblick' }))
    expect(screen.getByRole('button', { name: 'Add as stop' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Use as lodging' })).not.toBeInTheDocument()
  })
})

describe('PoiSearch detail rows', () => {
  async function openCharger(details: Record<string, string>) {
    stubApi([{ ...charger, details }])
    renderSearch()
    await userEvent.click(screen.getByRole('button', { name: /^(Chargers|Ladesäulen)$/ }))
    await userEvent.click(await screen.findByRole('button', { name: /^(Details for|Details zu) Ionity Sintra$/ }))
  }

  it('shows labelled English detail rows and drops unknown keys', async () => {
    await openCharger({ capacity: '1200', 'socket:type2': '2', 'socket:chademo': 'yes', 'socket:made_up': '3', wheelchair: 'yes' })
    expect(screen.getByText('Capacity: 1,200')).toBeInTheDocument()
    expect(screen.getByText('Type 2 sockets: 2')).toBeInTheDocument()
    expect(screen.getByText('CHAdeMO sockets: yes')).toBeInTheDocument()
    expect(screen.queryByText(/socket:|made_up|wheelchair|capacity:/)).not.toBeInTheDocument()
  })

  it('shows German labels and no raw keys in German', async () => {
    await i18n.changeLanguage('de')
    await openCharger({ capacity: '1200', 'socket:type2': '2', 'socket:chademo': 'yes', 'socket:made_up': '3' })
    expect(screen.getByText('Stellplätze: 1.200')).toBeInTheDocument()
    expect(screen.getByText('Typ-2-Steckdosen: 2')).toBeInTheDocument()
    expect(screen.getByText('CHAdeMO-Steckdosen: ja')).toBeInTheDocument()
    expect(screen.queryByText(/socket:|made_up|capacity/)).not.toBeInTheDocument()
  })

  it('drops detail values that are not a count or yes', async () => {
    await openCharger({ capacity: 'lots', 'socket:type2': '<b>x</b>' })
    expect(screen.queryByText(/capacity|socket|type 2|lots|<b>/i)).not.toBeInTheDocument()
  })
})
