import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { syncEngine } from '../../shared/offline/instance'
import { stubApi } from '../assistant/testUtil'
import type { MapMarker } from '../map/TripMap'
import type { PlaceResult } from '../trips/api'
import { pollsQuery } from './api'
import { PollsSection } from './PollsSection'
import { feasibilityQuery, scheduleKeys } from '../trips/api'
import { poll, TRIP } from './testUtil'
import { useVoteTray } from './useVoteTray'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  act(() => void window.dispatchEvent(new Event('online')))
})

const POLLS = `GET /api/trips/${TRIP}/polls`
const place = (id: string, name: string): PlaceResult => ({
  id,
  name,
  longitude: -9,
  latitude: 38,
  address: null,
  country_code: 'PT',
  timezone: null,
  category: null,
})

let trayApi: ReturnType<typeof useVoteTray>

function Harness({
  canEdit = true,
  onMarkers = () => {},
  tripScope = false,
  starting = false,
}: {
  canEdit?: boolean
  onMarkers?: (m: MapMarker[]) => void
  tripScope?: boolean
  starting?: boolean
}) {
  const tray = useVoteTray()
  trayApi = tray
  const [dayId] = useState('d1')
  return (
    <PollsSection
      tripId={TRIP}
      dayId={tripScope ? null : dayId}
      dayLabel="Day 1"
      canEdit={canEdit}
      tray={tray}
      starting={starting}
      onMarkers={onMarkers}
    />
  )
}

function setup(handlers: Parameters<typeof stubApi>[0], props: Parameters<typeof Harness>[0] = {}) {
  const calls = stubApi({ [POLLS]: () => Response.json([]), ...handlers })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Harness {...props} />
    </QueryClientProvider>,
  )
  return Object.assign(calls, { client })
}

const setOnline = (value: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value)

describe('PollsSection create', () => {
  it('creates a poll from the collected candidates for the selected day', async () => {
    let created = false
    const calls = setup({
      [`POST /api/trips/${TRIP}/polls`]: () => ((created = true), Response.json(poll(), { status: 201 })),
      [POLLS]: () => Response.json(created ? [poll()] : []),
    })
    expect(screen.queryByRole('button', { name: 'Start vote' })).not.toBeInTheDocument()
    act(() => {
      trayApi.add(place('pl1', 'Camping Alfa'))
      trayApi.add(place('pl2', 'Camping Beta'))
    })
    expect(await screen.findByText('Camping Alfa')).toBeInTheDocument()
    await userEvent.type(screen.getByRole('textbox', { name: 'Question' }), 'Where do we sleep?')
    await userEvent.click(screen.getByRole('button', { name: 'Start vote' }))
    const post = calls.find((c) => c.key === `POST /api/trips/${TRIP}/polls`)!
    expect(JSON.parse(post.init!.body as string)).toEqual({
      question: 'Where do we sleep?',
      day_id: 'd1',
      place_ids: ['pl1', 'pl2'],
    })
    expect(await screen.findByRole('group', { name: 'Where do we sleep?' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Question' })).not.toBeInTheDocument()
  })

  it('needs two candidates and lets one be removed', async () => {
    setup({})
    act(() => trayApi.add(place('pl1', 'Camping Alfa')))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Question' }), 'Q')
    expect(screen.getByRole('button', { name: 'Start vote' })).toBeDisabled()
    act(() => trayApi.add(place('pl2', 'Camping Beta')))
    expect(screen.getByRole('button', { name: 'Start vote' })).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: 'Remove Camping Beta' }))
    expect(screen.getByRole('button', { name: 'Start vote' })).toBeDisabled()
  })

  it('does not show the tray to viewers', async () => {
    setup({}, { canEdit: false })
    act(() => trayApi.add(place('pl1', 'Camping Alfa')))
    expect(screen.queryByRole('textbox', { name: 'Question' })).not.toBeInTheDocument()
  })
})

describe('PollsSection voting', () => {
  it('never offers a deleted place as the tied winner', async () => {
    const [alfa, beta] = poll().options
    const gone = { ...alfa, unavailable: true, votes: 1 }
    setup({ [POLLS]: () => Response.json([poll({ options: [gone, { ...beta, votes: 1 }], total_votes: 2 })]) })
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    expect(screen.queryByRole('radio', { name: 'Camping Alfa' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close and add to Day 1' })).toBeEnabled()
  })

  it('shows the translated text when a vote hits an option that just became unavailable', async () => {
    setup({
      [POLLS]: () => Response.json([poll()]),
      [`POST /api/trips/${TRIP}/polls/poll1/vote`]: () =>
        Response.json({ code: 'poll_option_unavailable', message: 'gone' }, { status: 409 }),
    })
    const group = await screen.findByRole('group', { name: 'Where do we sleep?' })
    await userEvent.click(within(group).getByRole('button', { name: /Camping Beta/ }))
    expect(await screen.findByText("This option's place is no longer in the trip.")).toBeInTheDocument()
  })

  it('shows an option whose place left the trip as unavailable, without a vote button', async () => {
    const base = poll()
    setup({ [POLLS]: () => Response.json([poll({ options: [{ ...base.options[0], unavailable: true }, base.options[1]] })]) })
    const group = await screen.findByRole('group', { name: 'Where do we sleep?' })
    expect(within(group).queryByRole('button', { name: /Camping Alfa/ })).not.toBeInTheDocument()
    expect(within(group).getByText('Camping Alfa')).toBeInTheDocument()
    expect(within(group).getByText('No longer in the trip')).toBeInTheDocument()
    expect(within(group).getByRole('button', { name: /Camping Beta/ })).toBeEnabled()
  })

  it('shows counts and my vote, and casts and withdraws a vote', async () => {
    let current = poll()
    const calls = setup({
      [POLLS]: () => Response.json([current]),
      [`POST /api/trips/${TRIP}/polls/poll1/vote`]: () => {
        current = poll({ my_vote_option_id: 'o2', options: [{ ...poll().options[0], votes: 2 }, { ...poll().options[1], votes: 2 }], total_votes: 4 })
        return Response.json(current)
      },
      [`DELETE /api/trips/${TRIP}/polls/poll1/vote`]: () => {
        current = poll()
        return Response.json(current)
      },
    })
    const group = await screen.findByRole('group', { name: 'Where do we sleep?' })
    const beta = within(group).getByRole('button', { name: /Camping Beta/ })
    expect(beta).toHaveAttribute('aria-pressed', 'false')
    expect(beta).toHaveTextContent('1')
    await userEvent.click(beta)
    await waitFor(() => expect(beta).toHaveAttribute('aria-pressed', 'true'))
    expect(beta).toHaveTextContent('2')
    expect(JSON.parse(calls.find((c) => c.key.startsWith('POST') && c.key.endsWith('/vote'))!.init!.body as string)).toEqual({ option_id: 'o2' })
    await userEvent.click(beta)
    await waitFor(() => expect(beta).toHaveAttribute('aria-pressed', 'false'))
    expect(calls.some((c) => c.key === `DELETE /api/trips/${TRIP}/polls/poll1/vote`)).toBe(true)
  })

  it('draws the options of open polls on the map', async () => {
    const onMarkers = vi.fn()
    setup({ [POLLS]: () => Response.json([poll()]) }, { onMarkers })
    await screen.findByRole('group', { name: 'Where do we sleep?' })
    const last = onMarkers.mock.calls.at(-1)![0] as MapMarker[]
    expect(last.map((m) => m.name)).toEqual(['Camping Alfa', 'Camping Beta'])
    expect(last.every((m) => m.poi)).toBe(true)
  })

  it('only lists polls of the selected day', async () => {
    setup({ [POLLS]: () => Response.json([poll(), poll({ id: 'p2', day_id: 'd2', question: 'Other day' })]) })
    await screen.findByRole('group', { name: 'Where do we sleep?' })
    expect(screen.queryByText('Other day')).not.toBeInTheDocument()
  })
})

describe('PollsSection close', () => {
  const CLOSE = `POST /api/trips/${TRIP}/polls/poll1/close`

  it('closes with the leader, adds it to the day and syncs', async () => {
    const sync = vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
    const calls = setup({
      [POLLS]: () => Response.json([poll()]),
      [CLOSE]: () => Response.json(poll({ status: 'closed' })),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    expect(screen.getByText(/Camping Alfa wins/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Close and add to Day 1' }))
    const body = JSON.parse(calls.find((c) => c.key === CLOSE)!.init!.body as string)
    expect(body).toEqual({ add_winner_to_day: true, day_id: 'd1' })
    await waitFor(() => expect(sync).toHaveBeenCalled())
    expect(await screen.findByText('Closed')).toBeInTheDocument()
  })

  it('asks for the winner on a tie', async () => {
    const tied = poll({ options: [{ ...poll().options[0], votes: 1 }, { ...poll().options[1], votes: 1 }], total_votes: 2 })
    const calls = setup({
      [POLLS]: () => Response.json([tied]),
      [CLOSE]: () => Response.json(poll({ status: 'closed' })),
    })
    vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    const confirm = screen.getByRole('button', { name: 'Close and add to Day 1' })
    expect(confirm).toBeDisabled()
    await userEvent.click(screen.getByRole('radio', { name: 'Camping Beta' }))
    await userEvent.click(confirm)
    expect(JSON.parse(calls.find((c) => c.key === CLOSE)!.init!.body as string)).toEqual({
      add_winner_to_day: true,
      day_id: 'd1',
      option_id: 'o2',
    })
  })

  it('ignores a picked winner that is no longer a tied leader after a refetch', async () => {
    const [alfa, beta] = poll().options
    const gamma = { id: 'o3', place: { ...alfa.place, id: 'pl3', name: 'Camping Gamma' }, votes: 0 }
    let current = poll({ options: [{ ...alfa, votes: 1 }, { ...beta, votes: 1 }, gamma], total_votes: 2 })
    const calls = setup({ [POLLS]: () => Response.json([current]) })
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    await userEvent.click(screen.getByRole('radio', { name: 'Camping Beta' }))
    expect(screen.getByRole('button', { name: 'Close and add to Day 1' })).toBeEnabled()
    current = poll({ options: [{ ...alfa, votes: 1 }, { ...beta, votes: 0 }, { ...gamma, votes: 1 }], total_votes: 2 })
    await act(() => calls.client.invalidateQueries({ queryKey: ['polls', TRIP] }))
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Camping Gamma' })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Close and add to Day 1' })).toBeDisabled()
  })

  it('still refreshes warnings and shows the poll closed when the sync fails after closing', async () => {
    vi.spyOn(syncEngine, 'syncNow').mockRejectedValue(new Error('offline'))
    const calls = setup({
      [POLLS]: () => Response.json([poll()]),
      [CLOSE]: () => Response.json(poll({ status: 'closed' })),
    })
    const invalidate = vi.spyOn(calls.client, 'invalidateQueries')
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    await userEvent.click(screen.getByRole('button', { name: 'Close and add to Day 1' }))
    expect(await screen.findByText('Closed')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const keys = invalidate.mock.calls.map(([f]) => f?.queryKey)
    expect(keys).toContainEqual(feasibilityQuery(TRIP).queryKey)
    expect(keys).toContainEqual(scheduleKeys(TRIP))
  })

  it('can close without adding a stop', async () => {
    const calls = setup({
      [POLLS]: () => Response.json([poll()]),
      [CLOSE]: () => Response.json(poll({ status: 'closed' })),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Add the winner to Day 1' }))
    await userEvent.click(screen.getByRole('button', { name: 'Close without adding' }))
    expect(JSON.parse(calls.find((c) => c.key === CLOSE)!.init!.body as string)).toEqual({ add_winner_to_day: false })
  })

  it('shows an error when closing fails', async () => {
    setup({
      [POLLS]: () => Response.json([poll()]),
      [CLOSE]: () => Response.json({ code: 'poll_closed', message: 'Poll is closed.' }, { status: 409 }),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    await userEvent.click(screen.getByRole('button', { name: 'Close and add to Day 1' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Poll is closed.')
  })

  it('hides close for viewers', async () => {
    setup({ [POLLS]: () => Response.json([poll()]) }, { canEdit: false })
    await screen.findByRole('group', { name: 'Where do we sleep?' })
    expect(screen.queryByRole('button', { name: 'Close vote' })).not.toBeInTheDocument()
  })
})

describe('PollsSection offline', () => {
  it('shows the last fetched poll read-only with a hint', async () => {
    setup({ [POLLS]: () => Response.json([poll({ my_vote_option_id: 'o1' })]) })
    const group = await screen.findByRole('group', { name: 'Where do we sleep?' })
    expect(within(group).getByRole('button', { name: /Camping Alfa/ })).toBeEnabled()
    act(() => {
      setOnline(false)
      window.dispatchEvent(new Event('offline'))
    })
    expect(screen.getByText(/Voting needs a connection/)).toBeInTheDocument()
    expect(within(group).getByRole('button', { name: /Camping Alfa/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Close vote' })).toBeDisabled()
  })
})

describe('PollsSection trip scope', () => {
  const NODAY = poll({ id: 'p0', day_id: null, question: 'Which country first?' })

  it('lists polls without a day and hides polls of a day', async () => {
    setup({ [POLLS]: () => Response.json([NODAY, poll()]) }, { tripScope: true })
    expect(await screen.findByRole('group', { name: 'Which country first?' })).toBeInTheDocument()
    expect(screen.queryByText('Where do we sleep?')).not.toBeInTheDocument()
  })

  it('does not offer adding the winner to a day when closing', async () => {
    const calls = setup({
      [POLLS]: () => Response.json([NODAY]),
      [`POST /api/trips/${TRIP}/polls/p0/close`]: () => Response.json({ ...NODAY, status: 'closed' }),
    }, { tripScope: true })
    await userEvent.click(await screen.findByRole('button', { name: 'Close vote' }))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Close without adding' }))
    const post = calls.find((c) => c.key === `POST /api/trips/${TRIP}/polls/p0/close`)!
    expect(JSON.parse(post.init!.body as string)).toEqual({ add_winner_to_day: false })
  })

  it('does not show the vote tray without a day', async () => {
    setup({}, { tripScope: true })
    act(() => trayApi.add(place('pl1', 'Camping Alfa')))
    expect(screen.queryByRole('button', { name: 'Start vote' })).not.toBeInTheDocument()
  })
})

describe('PollsSection delete', () => {
  const DEL = `DELETE /api/trips/${TRIP}/polls/poll1`

  it('lets an editor delete a poll after confirming', async () => {
    let gone = false
    const calls = setup({
      [POLLS]: () => Response.json(gone ? [] : [poll()]),
      [DEL]: () => ((gone = true), new Response(null, { status: 204 })),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Delete vote' }))
    expect(calls.some((c) => c.key === DEL)).toBe(false)
    const dialog = screen.getByRole('alertdialog', { name: 'Delete this vote?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(calls.some((c) => c.key === DEL)).toBe(true))
    await waitFor(() => expect(screen.queryByText('Where do we sleep?')).not.toBeInTheDocument())
  })

  it('can cancel the confirmation', async () => {
    const calls = setup({ [POLLS]: () => Response.json([poll()]) })
    await userEvent.click(await screen.findByRole('button', { name: 'Delete vote' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete vote' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Delete vote' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Delete vote' })).toHaveFocus()
    expect(calls.some((c) => c.key.startsWith('DELETE'))).toBe(false)
  })

  it('also deletes a closed poll', async () => {
    setup({ [POLLS]: () => Response.json([poll({ status: 'closed' })]) })
    expect(await screen.findByRole('button', { name: 'Delete vote' })).toBeInTheDocument()
  })

  it('hides delete for viewers and disables it offline', async () => {
    setup({ [POLLS]: () => Response.json([poll()]) }, { canEdit: false })
    await screen.findByRole('group', { name: 'Where do we sleep?' })
    expect(screen.queryByRole('button', { name: 'Delete vote' })).not.toBeInTheDocument()
  })

  it('disables delete offline', async () => {
    setup({ [POLLS]: () => Response.json([poll()]) })
    await screen.findByRole('group', { name: 'Where do we sleep?' })
    act(() => {
      setOnline(false)
      window.dispatchEvent(new Event('offline'))
    })
    expect(screen.getByRole('button', { name: 'Delete vote' })).toBeDisabled()
  })

  it('shows an error when deleting fails', async () => {
    setup({ [POLLS]: () => Response.json([poll()]), [DEL]: () => Response.json({ detail: 'nope' }, { status: 500 }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Delete vote' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })
})

describe('pollsQuery refetch interval', () => {
  const interval = (data: unknown) =>
    (pollsQuery(TRIP, 'd1').refetchInterval as (q: { state: { data: unknown } }) => unknown)({ state: { data } })

  it('polls every 8 s while the day has an open poll', () => {
    expect(interval([poll()])).toBe(8000)
  })

  it.each([
    ['a closed poll', [poll({ status: 'closed' })]],
    ['an open poll on another day', [poll({ day_id: 'd2' })]],
    ['an empty list', []],
    ['no data yet', undefined],
  ])('does not poll with %s', (_n, data) => {
    expect(interval(data)).toBe(false)
  })
})

describe('PollsSection start and result', () => {
  it('shows the new vote form with a hint when a vote is started from the day menu', async () => {
    setup({}, { starting: true })
    expect(await screen.findByRole('textbox', { name: 'Question' })).toBeInTheDocument()
    expect(screen.getByText(/Search a place and choose Add to vote/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start vote' })).toBeDisabled()
  })

  it('does not show the form to viewers who start nothing', async () => {
    setup({}, { starting: true, canEdit: false })
    expect(screen.queryByRole('textbox', { name: 'Question' })).not.toBeInTheDocument()
  })

  it('marks my vote with text on the option', async () => {
    setup({ [POLLS]: () => Response.json([poll({ my_vote_option_id: 'o2' })]) })
    const beta = await screen.findByRole('button', { name: /Camping Beta/ })
    expect(within(beta).getByText('Your vote')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /Camping Alfa/ })).queryByText('Your vote')).not.toBeInTheDocument()
  })

  it('shows the winner of a closed poll', async () => {
    setup({ [POLLS]: () => Response.json([poll({ status: 'closed' })]) })
    expect(await screen.findByText('Winner: Camping Alfa with 2 votes')).toBeInTheDocument()
  })

  it('shows a tie on a closed poll', async () => {
    const tied = poll({ status: 'closed' })
    tied.options[1].votes = 2
    setup({ [POLLS]: () => Response.json([tied]) })
    expect(await screen.findByText('Tie: Camping Alfa, Camping Beta')).toBeInTheDocument()
  })

  it('says nobody voted on a closed poll without votes', async () => {
    const empty = poll({ status: 'closed', total_votes: 0 })
    empty.options.forEach((o) => (o.votes = 0))
    setup({ [POLLS]: () => Response.json([empty]) })
    expect(await screen.findByText('Closed without votes')).toBeInTheDocument()
  })
})
