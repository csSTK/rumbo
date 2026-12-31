import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { db } from '../../shared/offline/db'

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada' }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]
type Role = 'owner' | 'editor' | 'viewer'

const SEARCH_HIT = {
  id: 'p-found', name: 'Mercado da Ribeira', longitude: -9.14, latitude: 38.7, address: 'Lisbon', country_code: 'PT',
  timezone: 'Europe/Lisbon', category: null,
}

async function setup(role: Role, items: { id: string; position: number; over?: Record<string, unknown> }[] = []) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lisbon', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'city_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role })
  for (const { id, position, over } of items) {
    await db.places.put({
      id: `p-${id}`, version: 1, deleted_at: null, name: id, longitude: 1, latitude: 2, country_code: 'PT',
    } as never)
    await db.wishlist_items.put({
      id, version: 1, deleted_at: null, trip_id: TRIP, place_id: `p-${id}`, note: null, category: null,
      added_by_user_id: 'u2', position, ...over,
    } as never)
  }
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    if (url.startsWith('/api/places/search')) return Promise.resolve(Response.json([SEARCH_HIT]))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/wishlist`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

vi.mock('../map/LazyTripMap', () => ({ default: () => null }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const names = () => screen.getAllByRole('listitem').map((li) => li.querySelector('.wishlist__name')?.textContent)

async function seedDays() {
  for (const [i, id] of ['d1', 'd2'].entries()) {
    await db.days.put({ id, version: 1, deleted_at: null, trip_id: TRIP, position: i, title: null, notes: null, overnight_stop_id: null } as never)
  }
  await db.stops.put({
    id: 's1', version: 1, deleted_at: null, day_id: 'd2', place_id: 'p-Cafe', position: 0, kind: 'food', planned_arrival: null,
    planned_departure: null, duration_minutes: null, notes: null, source: 'manual',
  } as never)
}

describe('wishlist page', () => {
  it('shows the city of each place from its address, else the country', async () => {
    await setup('owner', [{ id: 'Cafe', position: 0 }, { id: 'Castle', position: 1 }])
    await db.places.update('p-Cafe', { address: 'Rua Garrett 120, 1200-205 Lisboa, Portugal' } as never)
    renderPage()
    const cafe = (await screen.findByText('Cafe')).closest('li') as HTMLElement
    expect(await within(cafe).findByText('Lisboa')).toBeInTheDocument()
    expect(within(screen.getByText('Castle').closest('li') as HTMLElement).getByText('Portugal')).toBeInTheDocument()
  })

  it('shows On Day N when the place is a live stop', async () => {
    await setup('owner', [{ id: 'Cafe', position: 0 }, { id: 'Castle', position: 1 }])
    await seedDays()
    renderPage()
    const cafe = (await screen.findByText('Cafe')).closest('li') as HTMLElement
    expect(await within(cafe).findByText('On Day 2')).toBeInTheDocument()
    expect(within(screen.getByText('Castle').closest('li') as HTMLElement).queryByText(/On Day/)).toBeNull()
  })

  it('adds the place to a chosen day and keeps the item', async () => {
    await setup('owner', [{ id: 'Castle', position: 0 }])
    await seedDays()
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Add Castle to a day' }))
    await userEvent.click(await screen.findByRole('button', { name: /^Day 1\b/ }))
    expect(await screen.findByText('On Day 1')).toBeInTheDocument()
    expect(names()).toEqual(['Castle'])
  })

  it('clears the already-on-the-wishlist notice when the list changes', async () => {
    await setup('owner', [{ id: 'Castle', position: 0 }])
    await db.places.put({ id: 'p-found', version: 1, deleted_at: null, name: 'Mercado da Ribeira', longitude: 1, latitude: 2, country_code: 'PT' } as never)
    await db.wishlist_items.put({
      id: 'Mercado', version: 1, deleted_at: null, trip_id: TRIP, place_id: 'p-found', note: null, category: null, added_by_user_id: 'u2', position: 1,
    } as never)
    renderPage()
    await screen.findByText('Mercado da Ribeira')
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search places' }), 'Mercado')
    await userEvent.click(await screen.findByRole('button', { name: 'Save Mercado da Ribeira' }))
    expect(await screen.findByText('Mercado da Ribeira is already on the wishlist.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Remove Castle' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByText(/already on the wishlist/)).toBeNull())
  })

  it('shows a translated alert when saving a searched place fails', async () => {
    await setup('editor')
    const local = await import('./local')
    vi.spyOn(local, 'writeAddItem').mockRejectedValue(new Error('boom'))
    vi.spyOn(local, 'writeAddItemOutcome').mockRejectedValue(new Error('boom'))
    renderPage()
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search places' }), 'ribeira')
    await userEvent.click(await screen.findByRole('button', { name: 'Save Mercado da Ribeira' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save Mercado da Ribeira to the wishlist.')
  })

  it('keeps a failure alert when the list changes', async () => {
    await setup('editor', [{ id: 'Castle', position: 0 }])
    const local = await import('./local')
    vi.spyOn(local, 'writeAddItemOutcome').mockRejectedValue(new Error('boom'))
    renderPage()
    await screen.findByText('Castle')
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search places' }), 'ribeira')
    await userEvent.click(await screen.findByRole('button', { name: 'Save Mercado da Ribeira' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await db.wishlist_items.update('Castle', { note: 'changed' } as never)
    await db.wishlist_items.put({
      id: 'Other', version: 1, deleted_at: null, trip_id: TRIP, place_id: 'p-Castle', note: null, category: null, added_by_user_id: 'u2', position: 5,
    } as never)
    await waitFor(() => expect(screen.getAllByText('Castle')).toHaveLength(2))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save Mercado da Ribeira to the wishlist.')
    expect(screen.getByRole('alert')).toHaveClass('wishlist__notice')
  })

  it('saves once on a double tap and does not claim it was already saved', async () => {
    await setup('editor')
    const local = await import('./local')
    const spy = vi.spyOn(local, 'writeAddItemOutcome')
    renderPage()
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search places' }), 'ribeira')
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Save Mercado da Ribeira' }))
    expect(spy).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(names()).toEqual(['Mercado da Ribeira']))
    expect(screen.queryByText(/already on the wishlist/)).toBeNull()
  })

  it('disables Add to day with a hint when the trip has no days', async () => {
    await setup('owner', [{ id: 'Castle', position: 0 }])
    renderPage()
    const button = await screen.findByRole('button', { name: 'Add Castle to a day' })
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription(/no days yet/)
  })

  it('has no Add to day for viewers', async () => {
    await setup('viewer', [{ id: 'Castle', position: 0 }])
    renderPage()
    await screen.findByText('Castle')
    expect(screen.queryByRole('button', { name: /to a day/ })).toBeNull()
  })

  it('says You for items I added', async () => {
    await setup('owner', [{ id: 'Mine', position: 0, over: { added_by_user_id: 'u1' } }])
    renderPage()
    expect(await screen.findByText('Added by You')).toBeInTheDocument()
  })

  it('renders the items in order with category, note and who added them', async () => {
    await setup('owner', [
      { id: 'Cafe', position: 1, over: { category: 'food', note: 'Try the pasteis' } },
      { id: 'Castle', position: 0 },
    ])
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Wishlist' })).toBeInTheDocument()
    await waitFor(() => expect(names()).toEqual(['Castle', 'Cafe']))
    const cafe = screen.getAllByRole('listitem')[1]
    expect(within(cafe).getByText('food')).toBeInTheDocument()
    expect(within(cafe).getByText('Try the pasteis')).toBeInTheDocument()
    expect(await within(cafe).findByText('Added by Bo')).toBeInTheDocument()
  })

  it('shows an empty state that points to search and import', async () => {
    await setup('owner')
    renderPage()
    expect(await screen.findByText(/Nothing saved yet/)).toBeInTheDocument()
    expect(await screen.findByText(/import a Google Maps list/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import from Google Maps' })).toBeEnabled()
  })

  it('adds a place from search into the local store and queues a create', async () => {
    await setup('editor')
    renderPage()
    expect(await screen.findByText('Save a place')).toBeInTheDocument()
    expect(screen.queryByText('Add a stop')).not.toBeInTheDocument()
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search places' }), 'ribeira')
    await userEvent.click(await screen.findByRole('button', { name: 'Save Mercado da Ribeira' }))
    await waitFor(() => expect(names()).toEqual(['Mercado da Ribeira']))
    await waitFor(async () => {
      const queued = (await db.outbox.toArray()).find((e) => e.table === 'wishlist_items')
      expect(queued?.data).toMatchObject({ trip_id: TRIP, place_id: 'p-found' })
    })
  })

  it('edits note and category', async () => {
    await setup('owner', [{ id: 'Cafe', position: 0 }])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Cafe' }))
    await userEvent.type(screen.getByLabelText('Note'), 'Ask for a window seat')
    await userEvent.type(screen.getByLabelText('Category'), 'food')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Ask for a window seat')).toBeInTheDocument()
    expect(screen.getByText('food')).toBeInTheDocument()
    await waitFor(async () =>
      expect((await db.outbox.get('wishlist_items:Cafe'))?.data).toEqual({ note: 'Ask for a window seat', category: 'food' }),
    )
  })

  it('removes an item after confirming', async () => {
    await setup('owner', [{ id: 'Cafe', position: 0 }, { id: 'Castle', position: 1 }])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Cafe' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(names()).toEqual(['Castle']))
    expect((await db.outbox.get('wishlist_items:Cafe'))?.deleted).toBe(true)
  })

  it('keeps the item when the removal is cancelled', async () => {
    await setup('owner', [{ id: 'Cafe', position: 0 }])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Cafe' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(names()).toEqual(['Cafe'])
    expect(await db.outbox.get('wishlist_items:Cafe')).toBeUndefined()
  })

  it('reorders with the arrow keys on the handle', async () => {
    await setup('owner', [{ id: 'A', position: 0 }, { id: 'B', position: 1 }])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder B' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(names()).toEqual(['B', 'A']))
    await waitFor(async () => expect((await db.outbox.get('wishlist_items:B'))?.data).toEqual({ position: 0 }))
  })

  it('reorders by pointer drag', async () => {
    await setup('owner', [{ id: 'A', position: 0 }, { id: 'B', position: 1 }])
    renderPage()
    const handle = await screen.findByRole('button', { name: 'Reorder A' })
    const target = screen.getAllByRole('listitem')[1]
    handle.setPointerCapture = vi.fn()
    document.elementFromPoint = vi.fn(() => target)
    fireEvent.pointerDown(handle, { pointerId: 1 })
    fireEvent.pointerMove(handle, { pointerId: 1 })
    fireEvent.pointerUp(handle, { pointerId: 1 })
    await waitFor(async () => expect((await db.outbox.get('wishlist_items:A'))?.data).toEqual({ position: 1 }))
  })

  it('is read-only for viewers', async () => {
    await setup('viewer', [{ id: 'Cafe', position: 0, over: { note: 'Good coffee' } }])
    renderPage()
    expect(await screen.findByText('Good coffee')).toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import from Google Maps' })).not.toBeInTheDocument()
    for (const name of ['Edit Cafe', 'Remove Cafe', 'Reorder Cafe']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
  })

  it('writes to the outbox while the browser is offline', async () => {
    await setup('owner', [{ id: 'Cafe', position: 0 }])
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Cafe' }))
    await userEvent.type(screen.getByLabelText('Note'), 'Offline note')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Offline note')).toBeInTheDocument()
    expect((await db.outbox.get('wishlist_items:Cafe'))?.data).toEqual({ note: 'Offline note' })
    expect(screen.getByRole('searchbox', { name: 'Search places' })).toBeDisabled()
  })
})

describe('wishlist search area', () => {
  async function withDestination(box: number[], style = 'city_trip') {
    await setup('editor')
    await db.trips.update(TRIP, { travel_style: style, destination_place_id: 'p-dest' } as never)
    await db.places.put({ id: 'p-dest', version: 1, deleted_at: null, name: 'Alfama', longitude: -9.14, latitude: 38.72, country_code: 'PT', bbox: box } as never)
  }
  const searchUrl = () => {
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([u]) => new URL(String(u), 'http://x'))
    return calls.find((u) => u.pathname === '/api/places/search')
  }

  it('grows a neighbourhood-sized destination box to a city-sized area', async () => {
    await withDestination([-9.142, 38.716, -9.137, 38.723])
    renderPage()
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search places' }), 'ribeira')
    await waitFor(() => expect(searchUrl()).toBeDefined())
    const [w, , e] = searchUrl()!.searchParams.get('bbox')!.split(',').map(Number)
    expect((e - w) * 111.32 * Math.cos((38.7 * Math.PI) / 180)).toBeGreaterThan(15)
  })

  it('sends no box on a road trip', async () => {
    await withDestination([-9.142, 38.716, -9.137, 38.723], 'road_trip')
    renderPage()
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search places' }), 'ribeira')
    await waitFor(() => expect(searchUrl()).toBeDefined())
    expect(searchUrl()!.searchParams.has('bbox')).toBe(false)
  })
})
