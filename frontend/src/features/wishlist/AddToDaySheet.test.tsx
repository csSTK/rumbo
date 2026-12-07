import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { readDays, readStays } from '../trips/local'
import { seedItinerary, type SeedDay } from '../trips/testSeed'
import { renderWithI18n } from '../../test/renderWithI18n'
import { AddToDaySheet } from './AddToDaySheet'
import type { WishlistItem } from './api'
import { wishlistDayNumbers } from './wishlistMarkers'

const TRIP = '11111111-1111-4111-8111-111111111111'

const day = (id: string, position: number, stops: SeedDay['stops'] = []): SeedDay => ({
  id, trip_id: TRIP, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops,
})

const item: WishlistItem = {
  id: 'w1', trip_id: TRIP, place_id: 'p-wish', note: 'Try the pasteis', category: null, added_by_user_id: null,
  position: 0, version: 1,
  place: { id: 'p-wish', name: 'Pasteis de Belem', longitude: -9.2, latitude: 38.69, country_code: 'PT', timezone: 'Europe/Lisbon' },
}

async function setup(role: 'owner' | 'viewer' = 'owner') {
  await seedItinerary(
    { id: TRIP, title: 'Lisbon', start_date: '2026-11-10', end_date: '2026-11-12', travel_style: 'city_trip' },
    role,
    [
      day('d1', 0),
      day('d2', 1, [
        {
          id: 's-old', position: 0, place_id: 'p-old', place: { id: 'p-old', name: 'Old', longitude: 1, latitude: 2, country_code: 'PT' },
          kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
        },
      ]),
    ],
  )
  await db.places.put({ id: 'p-bairro', version: 1, deleted_at: null, name: 'Bairro Alto', longitude: 1, latitude: 2, country_code: 'PT' } as never)
  await db.stays.put({ id: 'st1', trip_id: TRIP, place_id: 'p-bairro', position: 0, nights: 2, notes: null, version: 1, deleted_at: null } as never)
  await db.days.update('d2', { stay_id: 'st1' })
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
  return { days: await readDays(db, TRIP), stays: await readStays(db, TRIP) }
}

afterEach(() => vi.unstubAllGlobals())

describe('AddToDaySheet', () => {
  it('lists every day with its number, date and stay', async () => {
    const { days, stays } = await setup()
    await renderWithI18n(<AddToDaySheet item={item} days={days} stays={stays} startDate="2026-11-10" onClose={vi.fn()} />)
    expect(screen.getByRole('button', { name: /^Day 1\b/ })).toBeInTheDocument()
    const second = screen.getByRole('button', { name: /^Day 2\b/ })
    expect(second).toHaveTextContent('Bairro Alto')
  })

  it('appends a stop for the place at the end of the chosen day offline and keeps the item', async () => {
    const { days, stays } = await setup()
    await db.wishlist_items.put({ id: 'w1', version: 1, deleted_at: null, trip_id: TRIP, place_id: 'p-wish', position: 0 } as never)
    const onClose = vi.fn()
    await renderWithI18n(<AddToDaySheet item={item} days={days} stays={stays} startDate="2026-11-10" onClose={onClose} />)
    await userEvent.click(screen.getByRole('button', { name: /^Day 2\b/ }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    const after = await readDays(db, TRIP)
    expect(after[1].stops.map((s) => [s.place_id, s.position])).toEqual([['p-old', 0], ['p-wish', 1]])
    expect(after[0].stops).toEqual([])
    expect((await db.wishlist_items.get('w1'))?.deleted_at).toBeNull()
    const queued = await db.outbox.toArray()
    expect(queued.some((o) => o.table === 'stops')).toBe(true)
    expect(wishlistDayNumbers([item], after).get('w1')).toBe(2)
  })

  it('gives the stop a kind from the saved place category', async () => {
    const { days, stays } = await setup()
    await renderWithI18n(<AddToDaySheet item={{ ...item, category: 'museum' }} days={days} stays={stays} startDate={null} onClose={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /^Day 1\b/ }))
    await waitFor(async () => expect((await db.stops.toArray()).find((s) => s.place_id === 'p-wish')?.kind).toBe('sight'))
  })

  it('prefers the cached place category over the item label', async () => {
    const { days, stays } = await setup()
    await db.places.put({ id: 'p-wish', version: 1, deleted_at: null, name: 'Pasteis de Belem', longitude: -9.2, latitude: 38.69, country_code: 'PT', category: 'museum' } as never)
    await renderWithI18n(<AddToDaySheet item={{ ...item, category: null }} days={days} stays={stays} startDate={null} onClose={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /^Day 1\b/ }))
    await waitFor(async () => expect((await db.stops.toArray()).find((s) => s.place_id === 'p-wish')?.kind).toBe('sight'))
  })

  it('gives a free-text label the other kind', async () => {
    const { days, stays } = await setup()
    await renderWithI18n(<AddToDaySheet item={{ ...item, category: 'Must see' }} days={days} stays={stays} startDate={null} onClose={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /^Day 1\b/ }))
    await waitFor(async () => expect((await db.stops.toArray()).find((s) => s.place_id === 'p-wish')?.kind).toBe('other'))
  })

  it('does nothing for a viewer', async () => {
    const { days, stays } = await setup('viewer')
    const onClose = vi.fn()
    await renderWithI18n(<AddToDaySheet item={item} days={days} stays={stays} startDate={null} onClose={onClose} />)
    await userEvent.click(screen.getByRole('button', { name: /^Day 1\b/ }))
    expect((await readDays(db, TRIP))[0].stops).toEqual([])
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })
})

describe('AddToDaySheet edge cases', () => {
  it('shows an error and stays open when the place is not in the local store', async () => {
    const { days, stays } = await setup()
    const onClose = vi.fn()
    await renderWithI18n(<AddToDaySheet item={{ ...item, place: null }} days={days} stays={stays} startDate={null} onClose={onClose} />)
    await userEvent.click(screen.getByRole('button', { name: /^Day 1\b/ }))
    expect(screen.getByRole('alert')).toHaveTextContent('not available on your device')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('calls onAdded instead of onClose after adding, and onClose only on cancel', async () => {
    const { days, stays } = await setup()
    const onClose = vi.fn()
    const onAdded = vi.fn()
    await renderWithI18n(<AddToDaySheet item={item} days={days} stays={stays} startDate={null} onClose={onClose} onAdded={onAdded} />)
    await userEvent.click(screen.getByRole('button', { name: /^Day 1\b/ }))
    await waitFor(() => expect(onAdded).toHaveBeenCalled())
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('wishlistDayNumbers', () => {
  it('gives the first day that has a live stop at the place and none for unplanned items', () => {
    const stopAt = (placeId: string) => ({ place_id: placeId }) as never
    const days = [{ id: 'a', stops: [] }, { id: 'b', stops: [stopAt('p-wish')] }, { id: 'c', stops: [stopAt('p-wish')] }] as never
    const other = { ...item, id: 'w2', place_id: 'p-none' }
    const map = wishlistDayNumbers([item, other], days)
    expect(map.get('w1')).toBe(2)
    expect(map.has('w2')).toBe(false)
  })
})
