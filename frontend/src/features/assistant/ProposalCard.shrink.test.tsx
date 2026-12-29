import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { journalRow, mediaResponse } from '../trips/day/dayContentTestSeed'
import { seedItinerary } from '../trips/testSeed'
import { ProposalCard } from './ProposalCard'

const TRIP = 'trip-1'

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await db.clearAll()
})

/** A stay of three nights (d0..d2) shrunk to two: d2 goes. */
async function renderShrink(o: { photos?: Record<string, number>; note?: boolean; noStay?: boolean; hang?: boolean } = {}) {
  vi.stubGlobal('fetch', vi.fn((url: string) => o.hang ? new Promise(() => {}) : Promise.resolve(mediaResponse(url, o.photos) ?? Response.json({ code: 'nf', message: 'no' }, { status: 404 }))))
  await seedItinerary(
    { id: TRIP, title: 'T', start_date: '2027-05-01' },
    'editor',
    [0, 1, 2].map((i) => ({
      id: `d${i}`, trip_id: TRIP, position: i, title: null, notes: null, overnight_stop_id: null, stay_id: 's1', lodging_id: null, version: 1, stops: [],
    })) as never,
  )
  await db.places.put({ id: 'p1', version: 1, deleted_at: null, name: 'Lisbon', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: 'city' } as never)
  if (!o.noStay) await db.stays.put({ id: 's1', version: 1, trip_id: TRIP, place_id: 'p1', position: 0, nights: 3, notes: null, deleted_at: null } as never)
  if (o.note) await db.journal_entries.put(journalRow('j1', 'd2'))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <ProposalCard
        summary="Shorter Lisbon"
        ops={[{
          op: 'set_stay_nights',
          label: 'Change Lisbon from 3 to 2 nights',
          code: 'set_stay_nights_shrinks',
          params: { name: 'Lisbon', old: 3, new: 2 },
          stay_id: 's1',
        }]}
        tripId={TRIP}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />
    </QueryClientProvider>,
  )
}

describe('ProposalCard stay shrink', () => {
  it('names the journal note and photos of the removed day before Confirm', async () => {
    await renderShrink({ note: true, photos: { d2: 2 } })
    await waitFor(() => expect(screen.getByRole('group', { name: 'Proposed changes' })).toHaveTextContent('This also removes 1 journal note and 2 photos.'))
    // Stored before moves existed: the old wording stays true.
    expect(screen.getByRole('group', { name: 'Proposed changes' })).toHaveTextContent('(the last days and their stops are removed)')
  })

  it('ignores content of the days that stay', async () => {
    await renderShrink({ photos: { d0: 3 } })
    await waitFor(() => expect(screen.getByRole('group', { name: 'Proposed changes' })).toHaveTextContent('This day is empty.'))
  })

  it('says it could not check photos when the device is offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderShrink({ note: true })
    await waitFor(() => expect(screen.getByRole('group', { name: 'Proposed changes' })).toHaveTextContent(/1 journal note\. Photos and GPX tracks can’t be checked right now/))
  })

  it('says nothing is known when the stay row is missing locally', async () => {
    await renderShrink({ noStay: true })
    await waitFor(() => expect(screen.getByRole('group', { name: 'Proposed changes' })).toHaveTextContent('can’t be checked right now'))
  })

  it('says it is still checking while the photo list is loading', async () => {
    await renderShrink({ note: true, hang: true })
    expect(await screen.findByRole('status')).toHaveTextContent('Checking for photos and GPX tracks')
  })

  it('hides the loss line once the shrink op is unticked', async () => {
    await renderShrink({ note: true })
    await waitFor(() => expect(screen.getByRole('group', { name: 'Proposed changes' })).toHaveTextContent('1 journal note'))
    await userEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('group', { name: 'Proposed changes' })).not.toHaveTextContent('journal note')
  })
})

const move = (stopId: string, name: string) => ({
  op: 'move_stop',
  label: `Move ${name} to day 2`,
  code: 'move_stop',
  stop_id: stopId,
  params: { name, day: 2, from_day: 3, shrink_op: 0 },
})

const seedStop = (id: string, position: number) => ({
  id, position, place_id: `p-${id}`, place: { id: `p-${id}`, name: id, longitude: -9, latitude: 38, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
})

/** A stay of three nights shrunk to `nights`: the day-3 stops st1 and st2 are moved by ops 1 and 2; op 3 is unrelated. */
async function renderMoves(o: { photos?: Record<string, number>; canConfirm?: boolean; nights?: number; old?: number; applied?: number[] } = {}) {
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(mediaResponse(url, o.photos) ?? Response.json({ code: 'nf', message: 'no' }, { status: 404 }))))
  await seedItinerary(
    { id: TRIP, title: 'T', start_date: '2027-05-01' },
    'editor',
    [0, 1, 2].map((i) => ({
      id: `d${i}`, trip_id: TRIP, position: i, title: null, notes: null, overnight_stop_id: null, stay_id: 's1', lodging_id: null, version: 1,
      stops: i === 2 ? [seedStop('st1', 0), seedStop('st2', 1)] : [],
    })) as never,
  )
  await db.places.put({ id: 'p1', version: 1, deleted_at: null, name: 'Lisbon', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: 'city' } as never)
  await db.stays.put({ id: 's1', version: 1, trip_id: TRIP, place_id: 'p1', position: 0, nights: 3, notes: null, deleted_at: null } as never)
  await db.private_notes.put({ id: 'n1', version: 1, deleted_at: null, trip_id: TRIP, day_id: null, stop_id: 'st1', text: 'ask for a table' } as never)
  const onConfirm = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <ProposalCard
        summary="Shorter Lisbon"
        ops={[
          {
            op: 'set_stay_nights',
            label: 'Change Lisbon nights',
            code: 'set_stay_nights_shrinks',
            params: { name: 'Lisbon', old: o.old ?? 3, new: o.nights ?? 2, listed_stops: ['st1', 'st2'] },
            stay_id: 's1',
          },
          move('st1', 'Belem Tower'),
          move('st2', 'Time Out Market'),
          { op: 'add_stop', label: 'Add Porto' },
        ]}
        tripId={TRIP}
        state={o.applied ? 'confirmed' : 'pending'}
        applied={o.applied && { op_indexes: o.applied, undo: null, days: [] }}
        canConfirm={o.canConfirm ?? true}
        busy={false}
        error={null}
        onConfirm={onConfirm}
        onReject={vi.fn()}
      />
    </QueryClientProvider>,
  )
  return { onConfirm }
}

const card = () => screen.getByRole('group', { name: 'Proposed changes' })
const box = (name: RegExp) => screen.getByRole('checkbox', { name })

describe('ProposalCard stay shrink with moved stops', () => {
  it('lists the moves with their target day under the stay change, ticked', async () => {
    await renderMoves()
    const list = await screen.findByRole('list', { name: 'Stops on the removed days' })
    const boxes = within(list).getAllByRole('checkbox')
    expect(boxes).toHaveLength(2)
    boxes.forEach((b) => expect(b).toBeChecked())
    expect(list).toHaveTextContent('Move Belem Tower to day 2')
    expect(card()).toHaveTextContent('Change Lisbon from 3 to 2 nights (the last days are removed; their stops are listed below)')
    expect(card()).not.toHaveTextContent('and their stops are removed')
  })

  it('does not count moved stops or their private notes as lost', async () => {
    await renderMoves()
    await waitFor(() => expect(card()).toHaveTextContent('Nothing else is removed with this day.'))
    expect(card()).not.toHaveTextContent(/\d stops?\b/)
    expect(card()).not.toHaveTextContent('private note')
  })

  it('keeps naming other content of the removed day', async () => {
    await renderMoves({ photos: { d2: 2 } })
    await waitFor(() => expect(card()).toHaveTextContent('This also removes 2 photos.'))
  })

  it('says an unticked move removes the stop, counts it as lost and leaves it out of the confirm', async () => {
    const { onConfirm } = await renderMoves()
    await userEvent.click(box(/Belem Tower/))
    expect(box(/Belem Tower/)).toHaveAccessibleDescription('This stop will be removed with its day.')
    await waitFor(() => expect(card()).toHaveTextContent('This also removes 1 stop and 1 private note of yours.'))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledWith([0, 2, 3])
  })

  it('unticks and disables the moves with the stay change and never confirms them without it', async () => {
    const { onConfirm } = await renderMoves()
    await userEvent.click(box(/Change Lisbon/))
    for (const name of [/Belem Tower/, /Time Out Market/]) {
      expect(box(name)).toBeDisabled()
      expect(box(name)).not.toBeChecked()
    }
    expect(card()).not.toHaveTextContent('will be removed')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledWith([3])
  })

  it('restores the earlier ticks when the stay change is ticked again', async () => {
    await renderMoves()
    await userEvent.click(box(/Belem Tower/))
    await userEvent.click(box(/Change Lisbon/))
    await userEvent.click(box(/Change Lisbon/))
    expect(box(/Belem Tower/)).not.toBeChecked()
    expect(box(/Time Out Market/)).toBeChecked()
    expect(box(/Time Out Market/)).toBeEnabled()
  })

  it('names the removed day even when the nights count goes up', async () => {
    await renderMoves({ old: 1, nights: 2, photos: { d2: 1 } })
    await waitFor(() => expect(card()).toHaveTextContent('This also removes 1 photo.'))
  })

  it('shows viewers the moves without checkboxes', async () => {
    await renderMoves({ canConfirm: false })
    expect(await screen.findByRole('list', { name: 'Stops on the removed days' })).toHaveTextContent('Move Time Out Market to day 2')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
  })
})

describe('ProposalCard confirmed stay shrink', () => {
  const line = (name: string) => screen.getByText(new RegExp(name)).closest('li') as HTMLElement

  it('says an unticked move of an applied shrink was removed with its day', async () => {
    await renderMoves({ applied: [0, 2] })
    expect(line('Move Belem Tower')).toHaveTextContent('Removed with its day')
    expect(line('Move Belem Tower')).not.toHaveTextContent('Not applied')
    expect(line('Move Time Out Market')).not.toHaveTextContent(/Removed with its day|Not applied/)
    expect(line('Add Porto')).toHaveTextContent('Not applied')
  })

  it('keeps "Not applied" for the moves of an unapplied shrink', async () => {
    await renderMoves({ applied: [3] })
    expect(line('Move Belem Tower')).toHaveTextContent('Not applied')
    expect(card()).not.toHaveTextContent('Removed with its day')
  })
})
