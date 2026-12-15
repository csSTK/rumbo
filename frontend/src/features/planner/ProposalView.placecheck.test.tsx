import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubApi } from '../assistant/testUtil'
import { runsQuery, type PlannerRun, type PlaceAlternative } from './api'
import { ProposalView } from './ProposalView'
import { run, TRIP } from './testUtil'

afterEach(() => vi.unstubAllGlobals())

const ALTS: PlaceAlternative[] = [
  { place_id: 'alt-1', name: 'Camp Sintra', longitude: -9.38, latitude: 38.8, country: 'PT' },
  { place_id: 'alt-2', name: 'Camp Cascais', longitude: -9.42, latitude: 38.7, country: 'PT' },
]

/** One day with a plain stop, a far stop, a name-mismatch stay and a flagged lodging. */
function flagged(): PlannerRun {
  return run({
    proposal: {
      days: [
        {
          title: 'Day A',
          notes: null,
          stops: [
            { name: 'Plain stop', place_id: 'p0', unresolved: false, longitude: -9.1, latitude: 38.7, kind: 'sight', duration_minutes: 30, reason: '' },
            { name: 'Camp', place_id: 'p1', unresolved: false, longitude: 139.7, latitude: 35.7, kind: 'sight', duration_minutes: 30, reason: '', check_place: 'too_far', alternatives: ALTS },
          ],
        },
      ],
      stays: [
        {
          name: 'Sintra',
          place_id: 's1',
          unresolved: false,
          longitude: 10,
          latitude: 50,
          nights: 1,
          check_place: 'name_mismatch',
          alternatives: [ALTS[0]],
          lodgings: [
            { name: 'Hotel X', place_id: 'l1', first_night: 0, last_night: 0, check_place: 'too_far', alternatives: [ALTS[1]] },
          ],
        },
      ],
      assumptions: [],
      issues: [],
    },
  })
}

function Host({ canEdit }: { canEdit: boolean }) {
  const runs = useQuery({ ...runsQuery(TRIP), enabled: false })
  return <ProposalView tripId={TRIP} run={runs.data![0]} canEdit={canEdit} />
}

function setup(handlers: Parameters<typeof stubApi>[0] = {}, canEdit = true, initial = flagged()) {
  const calls = stubApi(handlers)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(runsQuery(TRIP).queryKey, [initial])
  render(
    <QueryClientProvider client={client}>
      <Host canEdit={canEdit} />
    </QueryClientProvider>,
  )
  return calls
}

const PICK = `PATCH /api/trips/${TRIP}/planner-runs/r1/pick-place`

describe('ProposalView place check', () => {
  it('shows the badge and alternatives for flagged items only', () => {
    setup()
    expect(screen.getAllByText('Check this place: far from the plan')).toHaveLength(2)
    expect(screen.getByText('Check this place: name differs')).toBeInTheDocument()
    expect(screen.getAllByText(/^Check this place/)).toHaveLength(3)
    const plain = screen.getByText('Plain stop').closest('li')!
    expect(within(plain).queryByText(/Check this place/)).toBeNull()
    const stop = screen.getByText('Camp').closest('li')!
    expect(within(stop).getByRole('button', { name: /Camp Sintra/ })).toHaveTextContent('PT')
    expect(within(stop).getByRole('button', { name: /Camp Cascais/ })).toBeInTheDocument()
  })

  it('labels each alternatives list with the flagged item name', () => {
    setup()
    expect(screen.getByRole('list', { name: 'Other matches for Camp' })).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Other matches for Sintra' })).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Other matches for Hotel X' })).toBeInTheDocument()
  })

  it('shows the distance from the flagged match', () => {
    setup()
    const stop = screen.getByText('Camp').closest('li')!
    // Tokyo to Sintra is about 11,000 km.
    expect(within(stop).getByRole('button', { name: /Camp Sintra/ })).toHaveTextContent(/1\d,\d{3} km/)
  })

  it('picks a stop alternative, sends the stop indexes and drops the badge', async () => {
    const picked = flagged()
    const stop = picked.proposal!.days[0].stops[1]
    stop.name = 'Camp Sintra'
    stop.place_id = 'alt-1'
    delete stop.check_place
    delete stop.alternatives
    const calls = setup({ [PICK]: () => Response.json(picked) })
    const li = screen.getByText('Camp').closest('li')!
    await userEvent.click(within(li).getByRole('button', { name: /Camp Sintra/ }))
    await vi.waitFor(() => expect(screen.queryByText('Camp')).toBeNull())
    expect(JSON.parse(calls.find((c) => c.key === PICK)!.init!.body as string)).toEqual({ day_index: 0, stop_index: 1, place_id: 'alt-1' })
    expect(screen.getAllByText(/^Check this place/)).toHaveLength(2)
  })

  it('sends stay and lodging indexes for stays and lodgings', async () => {
    const calls = setup({ [PICK]: () => Response.json(flagged()) })
    const stay = screen.getByText('Check this place: name differs').closest('div')!
    await userEvent.click(within(stay).getByRole('button', { name: /Camp Sintra/ }))
    await vi.waitFor(() => expect(calls.some((c) => c.key === PICK)).toBe(true))
    expect(JSON.parse(calls.find((c) => c.key === PICK)!.init!.body as string)).toEqual({ stay_index: 0, place_id: 'alt-1' })
    const lodging = screen.getByText('Hotel X').closest('li')!
    await userEvent.click(within(lodging).getByRole('button', { name: /Camp Cascais/ }))
    await vi.waitFor(() => expect(calls.filter((c) => c.key === PICK)).toHaveLength(2))
    expect(JSON.parse(calls.filter((c) => c.key === PICK)[1].init!.body as string)).toEqual({ stay_index: 0, lodging_index: 0, place_id: 'alt-2' })
  })

  it('keeps Apply all enabled while a flag is unpicked', () => {
    setup()
    expect(screen.getByRole('button', { name: 'Apply all' })).toBeEnabled()
  })

  it('shows an error when the pick fails and keeps the badge', async () => {
    setup({ [PICK]: () => Response.json({ code: 'internal', message: 'boom' }, { status: 500 }) })
    const li = screen.getByText('Camp').closest('li')!
    await userEvent.click(within(li).getByRole('button', { name: /Camp Sintra/ }))
    expect(await screen.findByText(/Could not pick this place/)).toBeInTheDocument()
    expect(screen.getAllByText(/^Check this place/)).toHaveLength(3)
  })

  it('shows the badge but no pick control to viewers', () => {
    setup({}, false)
    expect(screen.getAllByText(/^Check this place/)).toHaveLength(3)
    expect(screen.queryByRole('button', { name: /Camp Sintra/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Camp Cascais/ })).toBeNull()
  })
})
