import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, screen, waitFor } from '@testing-library/react'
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
