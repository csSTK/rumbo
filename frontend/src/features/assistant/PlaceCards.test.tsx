import { renderWithI18n } from '../../test/renderWithI18n'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { seedItinerary } from '../trips/testSeed'
import { getSnapshot, resetMapChannel } from './mapChannel'
import { writeAddItemOutcome } from '../wishlist/local'
import { PlaceCards } from './PlaceCards'

// Wraps the real writeAddItemOutcome so a test can hold one call open.
vi.mock('../wishlist/local', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../wishlist/local')>()
  return { ...actual, writeAddItemOutcome: vi.fn(actual.writeAddItemOutcome) }
})

const TRIP = 't1'
const place = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  place_id: id,
  name,
  category: 'food',
  lat: 2.1,
  lon: 1,
  opening_hours: null,
  ...over,
})
const anchorStop = {
  id: 's1',
  position: 0,
  place_id: 'pa',
  place: { id: 'pa', name: 'Hotel', longitude: 1, latitude: 2, country_code: 'PT' },
  kind: 'visit',
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: 'manual',
  version: 1,
}
const day = (id: string, position: number, stops: (typeof anchorStop)[] = []) => ({
  id,
  trip_id: TRIP,
  position,
  title: null,
  notes: null,
  overnight_stop_id: null,
  version: 1,
  stops,
})

async function seed(role: 'owner' | 'editor' | 'viewer' = 'editor') {
  await seedItinerary({ id: TRIP, title: 'T' }, role, [day('d1', 0, [anchorStop]), day('d2', 1)])
}

const base = { tripId: TRIP, canEdit: true, openDayId: 'd1' as string | undefined }

beforeEach(() => resetMapChannel())
afterEach(() => vi.restoreAllMocks())

describe('PlaceCards', () => {
  it('renders one card per place with name, category and distance from the day anchor', async () => {
    await seed()
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria'), place('p2', 'Bakery', { category: 'cafe' })]} onAdd={vi.fn()} />)
    expect(await screen.findByText('Cervejaria')).toBeInTheDocument()
    expect(screen.getByText('Bakery')).toBeInTheDocument()
    expect(screen.getByText('Food')).toBeInTheDocument()
    expect((await screen.findAllByText('11 km')).length).toBe(2)
  })

  it('renders nothing for an empty list', async () => {
    await seed()
    const { container } = render(<PlaceCards {...base} places={[]} onAdd={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('hides the distance when there is no anchor', async () => {
    await seedItinerary({ id: TRIP, title: 'T' }, 'editor', [day('d1', 0)])
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={vi.fn()} />)
    await screen.findByText('Cervejaria')
    expect(screen.queryByText(/km$/)).toBeNull()
  })

  it('shows opening hours when the place has them', async () => {
    await seed()
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria', { opening_hours: 'Mo-Su 10:00-22:00' }), place('p2', 'Bakery')]} onAdd={vi.fn()} />)
    expect(await screen.findByText('Mo-Su 10:00-22:00')).toBeInTheDocument()
  })

  it('flies the map to the place and shows its marker when the card is tapped', async () => {
    await seed()
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Show Cervejaria on the map' }))
    expect(getSnapshot().fly?.point).toMatchObject({ lat: 2.1, lon: 1 })
    expect(getSnapshot().places).toEqual([{ id: 'p1', name: 'Cervejaria', lat: 2.1, lon: 1 }])
  })

  it('adds one place to the open day', async () => {
    await seed()
    const onAdd = vi.fn().mockResolvedValue(undefined)
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={onAdd} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add to day 1: Cervejaria' }))
    expect(onAdd).toHaveBeenCalledWith(['p1'], 'd1')
  })

  it('adds all places in one call with two or more places, and not with one', async () => {
    await seed()
    const onAdd = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(<PlaceCards {...base} places={[place('p1', 'A'), place('p2', 'B')]} onAdd={onAdd} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add all 2 to day 1' }))
    expect(onAdd).toHaveBeenCalledWith(['p1', 'p2'], 'd1')
    rerender(<PlaceCards {...base} places={[place('p1', 'A')]} onAdd={onAdd} />)
    expect(screen.queryByRole('button', { name: /^Add all \d+ to day \d+$/ })).toBeNull()
  })

  it('offers a day picker when no day is open', async () => {
    await seed()
    const onAdd = vi.fn().mockResolvedValue(undefined)
    render(<PlaceCards {...base} openDayId={undefined} places={[place('p1', 'A')]} onAdd={onAdd} />)
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Day' }), 'd2')
    await userEvent.click(screen.getByRole('button', { name: 'Add to day 2: A' }))
    expect(onAdd).toHaveBeenCalledWith(['p1'], 'd2')
  })

  it('shows no Add, Add all or Save buttons to a viewer', async () => {
    await seed('viewer')
    render(<PlaceCards {...base} canEdit={false} places={[place('p1', 'A'), place('p2', 'B')]} onAdd={vi.fn()} />)
    await screen.findByText('A')
    expect(screen.queryByRole('button', { name: /Add/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Save/ })).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('shows the error text of a failed add', async () => {
    await seed()
    const onAdd = vi.fn().mockRejectedValue(new ApiError(404, { code: 'not_found', message: 'Not found' }))
    render(<PlaceCards {...base} places={[place('p1', 'A')]} onAdd={onAdd} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add to day 1: A' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/not found/i)
  })

  it('saves a place to the wishlist through the outbox and then shows On the wishlist', async () => {
    await seed()
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save Cervejaria to wishlist' }))
    expect(await screen.findByText('On the wishlist')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Save Cervejaria to wishlist$/ })).toBeNull()
    const queued = await db.outbox.toArray()
    expect(queued.some((o) => o.table === 'wishlist_items')).toBe(true)
  })

  it('shows On the wishlist for a place that already is a wishlist item', async () => {
    await seed()
    await db.places.put({ id: 'p1', version: 1, deleted_at: null, name: 'Cervejaria', longitude: 1, latitude: 2.1, country_code: 'PT' } as never)
    await db.wishlist_items.put({ id: 'w1', version: 1, deleted_at: null, trip_id: TRIP, place_id: 'p1', note: null, category: null, added_by_user_id: null, position: 0 } as never)
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('On the wishlist')).toBeInTheDocument())
    expect(within(screen.getByRole('list')).queryByRole('button', { name: /Save/ })).toBeNull()
  })

  it('saves only once on a double tap and keeps Save disabled while pending', async () => {
    await seed()
    const actual = await vi.importActual<typeof import('../wishlist/local')>('../wishlist/local')
    let release!: () => void
    vi.mocked(writeAddItemOutcome).mockImplementationOnce(
      (...args) => new Promise((resolve) => (release = () => resolve(actual.writeAddItemOutcome(...args)))),
    )
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={vi.fn()} />)
    const save = await screen.findByRole('button', { name: 'Save Cervejaria to wishlist' })
    await userEvent.dblClick(save)
    expect(writeAddItemOutcome).toHaveBeenCalledTimes(1)
    expect(save).toBeDisabled()
    expect(save).toHaveAttribute('aria-busy', 'true')
    release()
    expect(await screen.findByText('On the wishlist')).toBeInTheDocument()
  })

  it('says so when the save fails and keeps the Save button', async () => {
    await seed()
    vi.mocked(writeAddItemOutcome).mockRejectedValueOnce(new Error('boom'))
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save Cervejaria to wishlist' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save Cervejaria to the wishlist.')
    expect(screen.getByRole('button', { name: 'Save Cervejaria to wishlist' })).toBeEnabled()
  })

  it('says already on the wishlist when the save finds a duplicate', async () => {
    await seed()
    vi.mocked(writeAddItemOutcome).mockResolvedValueOnce({ id: 'w1', already: true })
    render(<PlaceCards {...base} places={[place('p1', 'Cervejaria')]} onAdd={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save Cervejaria to wishlist' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Cervejaria is already on the wishlist.')
  })

  it('disables Add and Add all offline and says why', async () => {
    await seed()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    render(<PlaceCards {...base} places={[place('p1', 'A'), place('p2', 'B')]} onAdd={vi.fn()} />)
    expect(await screen.findByRole('button', { name: 'Add to day 1: A' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add all 2 to day 1' })).toBeDisabled()
    expect(screen.getByText('Adding places needs a connection.')).toBeInTheDocument()
  })

  it('labels the lodging categories of a nearby search', async () => {
    await seed()
    const places = [place('p1', 'A', { category: 'hostel' }), place('p2', 'B', { category: 'guest_house' })]
    render(<PlaceCards {...base} places={places} onAdd={vi.fn()} />)
    expect(await screen.findByText('Hostel')).toBeInTheDocument()
    expect(screen.getByText('Guest house')).toBeInTheDocument()
  })

  it('shows the category label of a known category in en and de, and hides an unknown one', async () => {
    await seed()
    const places = [place('p1', 'A', { category: 'museum' }), place('p2', 'B', { category: 'weird_osm_tag' })]
    const { unmount } = render(<PlaceCards {...base} places={places} onAdd={vi.fn()} />)
    expect(await screen.findByText('Museums')).toBeInTheDocument()
    expect(screen.queryByText('weird_osm_tag')).toBeNull()
    unmount()
    await renderWithI18n(<PlaceCards {...base} places={places} onAdd={vi.fn()} />, { language: 'de' })
    expect(await screen.findByText('Museen')).toBeInTheDocument()
  })
})
