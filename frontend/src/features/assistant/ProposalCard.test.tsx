import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { i18n } from '../../shared/i18n'
import { seedItinerary } from '../trips/testSeed'
import { getSnapshot, setPreview } from './mapChannel'
import { ProposalCard } from './ProposalCard'
import { db, type SyncedRow } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import type { ProposalApplied, ProposalOp } from './api'
import { stubApi } from './testUtil'

const card = async (ops: { op: string; label: string }[], onConfirm = vi.fn()) =>
  await renderWithI18n(
    <ProposalCard
      summary="Lodging change"
      ops={ops}
      state="pending"
      canConfirm
      busy={false}
      error={null}
      onConfirm={onConfirm}
      onReject={vi.fn()}
    />,
  )

describe('ProposalCard set_lodging', () => {
  it('renders the add variant with the server label and confirm button', async () => {
    const onConfirm = vi.fn()
    await card([{ op: 'set_lodging', label: 'Stay at Hotel Sintra on day 2' }], onConfirm)
    expect(screen.getByText('Stay at Hotel Sintra on day 2')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('renders the move variant with the day span', async () => {
    await card([{ op: 'set_lodging', label: 'Change lodging to Hostel Porto on days 2-3' }])
    expect(screen.getByText('Change lodging to Hostel Porto on days 2-3')).toBeInTheDocument()
  })

  it('renders the remove variant', async () => {
    await card([{ op: 'set_lodging', label: 'Remove lodging Hotel Sintra' }])
    expect(screen.getByText('Remove lodging Hotel Sintra')).toBeInTheDocument()
  })

  it('shows German confirm and reject buttons', async () => {
    await renderWithI18n(
      <ProposalCard
        summary="Unterkunft"
        ops={[{ op: 'set_lodging', label: 'Remove lodging Hotel Sintra' }]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
      { language: 'de' },
    )
    expect(screen.getByRole('button', { name: 'Bestätigen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ablehnen' })).toBeInTheDocument()
  })
})

describe('ProposalCard op codes', () => {
  const de = async (ops: { op: string; label: string; code?: string; params?: Record<string, string | number> }[]) =>
    await renderWithI18n(
      <ProposalCard summary="x" ops={ops} state="pending" canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
      { language: 'de' },
    )

  it('renders lodging ops in German from code and params', async () => {
    await de([
      { op: 'set_lodging', label: 'Stay at Hotel Sintra on days 2-3', code: 'lodging_add', params: { name: 'Hotel Sintra', first: 2, last: 3 } },
      { op: 'set_lodging', label: 'x', code: 'lodging_move_one', params: { name: 'Hostel Porto', first: 2, last: 2 } },
      { op: 'set_lodging', label: 'x', code: 'lodging_remove', params: { name: 'Hotel Sintra' } },
    ])
    expect(screen.getByText('Übernachtung in Hotel Sintra an den Tagen 2-3')).toBeInTheDocument()
    expect(screen.getByText('Unterkunft ändern auf Hostel Porto an Tag 2')).toBeInTheDocument()
    expect(screen.getByText('Unterkunft Hotel Sintra entfernen')).toBeInTheDocument()
  })

  it('renders itinerary ops in German', async () => {
    await de([
      { op: 'add_stop', label: 'x', code: 'add_stop', params: { name: 'Sintra', day: 2 } },
      { op: 'set_stay_nights', label: 'x', code: 'set_stay_nights', params: { name: 'Porto', old: 2, new: 3 } },
    ])
    expect(screen.getByText('Sintra zu Tag 2 hinzufügen')).toBeInTheDocument()
    expect(screen.getByText('Porto von 2 auf 3 Nächte ändern')).toBeInTheDocument()
  })
})

describe('ProposalCard add_expense', () => {
  const params = { amount: '42.50', currency: 'EUR', category: 'food', date: '2026-11-10', payer: 'Ana', split: 'exact' }
  const op = (code: string) => [{ op: 'add_expense', label: 'x', code, params }]
  it('shows amount, category, date and payer in English', async () => {
    await card(op('add_expense') as never)
    expect(screen.getByText('Add expense: 42.50 EUR (Food) on 11/10/2026, paid by Ana')).toBeInTheDocument()
  })
  it('names a non-equal split', async () => {
    await card(op('add_expense_split') as never)
    expect(screen.getByText(/paid by Ana; split: Exact amounts$/)).toBeInTheDocument()
  })
  it('renders the expense op in German with category, date and split', async () => {
    await renderWithI18n(
      <ProposalCard summary="x" ops={op('add_expense_split') as never} state="pending" canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
      { language: 'de' },
    )
    expect(
      screen.getByText('Ausgabe hinzufügen: 42.50 EUR (Essen) am 10.11.2026, bezahlt von Ana; Aufteilung: Exakte Beträge'),
    ).toBeInTheDocument()
  })
})

describe('ProposalCard summary code', () => {
  const coded = async (language: 'en' | 'de', count: number, summary = '') =>
    await renderWithI18n(
      <ProposalCard
        summary={summary}
        summaryCode="add_places"
        summaryParams={{ count }}
        ops={[]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
      { language },
    )

  it('renders the title from the code with the plural', async () => {
    await coded('en', 2)
    expect(screen.getByText('Add 2 places to a day')).toBeInTheDocument()
  })

  it('uses the singular for one place', async () => {
    await coded('en', 1)
    expect(screen.getByText('Add 1 place to a day')).toBeInTheDocument()
  })

  it('renders the German title', async () => {
    await coded('de', 3)
    expect(screen.getByText('3 Orte zu einem Tag hinzufügen')).toBeInTheDocument()
  })

  it('keeps the summary text when there is one', async () => {
    await coded('en', 2, 'Custom summary')
    expect(screen.getByText('Custom summary')).toBeInTheDocument()
  })
})

describe('ProposalCard op without catalog text', () => {
  it('falls back to the server label when the code has no catalog key', async () => {
    await renderWithI18n(
      <ProposalCard
        summary="Plan"
        ops={[{ op: 'made_up', label: 'Add stay Lisbon for 2 nights', code: 'made_up_code', params: { name: 'Lisbon' } }]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
    )
    expect(screen.getByText('Add stay Lisbon for 2 nights')).toBeInTheDocument()
  })
})

describe('ProposalCard skeleton ops', () => {
  const stay = async (params: Record<string, string | number | boolean>, language: 'en' | 'de' = 'en') =>
    await renderWithI18n(
      <ProposalCard
        summary="x"
        ops={[{ op: 'add_stay', label: 'server label', code: 'add_stay', params }]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
      { language },
    )
  const transport = async (extra: Record<string, string | number | boolean> = {}, language: 'en' | 'de' = 'en') =>
    await renderWithI18n(
      <ProposalCard
        summary="x"
        ops={[
          {
            op: 'add_transport',
            label: 'server label',
            code: 'add_transport',
            params: {
              mode: 'train',
              from: 'Berlin',
              to: 'Paris',
              departs: '2027-05-05T22:00',
              arrives: '2027-05-06T08:10',
              from_zone: 'Europe/Berlin',
              to_zone: 'Europe/Paris',
              starts_at: '2027-05-05T20:00:00+00:00',
              ends_at: '2027-05-06T06:10:00+00:00',
              estimated: false,
              ...extra,
            },
          },
        ]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
      { language },
    )

  it('shows the add_stay label with nights and day range and no hint', async () => {
    await stay({ name: 'Lisbon', nights: 3, first: 2, last: 4, appended: 0 })
    expect(screen.getByText('Stay in Lisbon for 3 nights (days 2-4)')).toBeInTheDocument()
    expect(screen.queryByText(/adds/)).not.toBeInTheDocument()
  })

  it('uses the singular for one night', async () => {
    await stay({ name: 'Lisbon', nights: 1, first: 2, last: 2, appended: 0 })
    expect(screen.getByText('Stay in Lisbon for 1 night (day 2)')).toBeInTheDocument()
  })

  it('shows the days-appended hint', async () => {
    await stay({ name: 'Lisbon', nights: 3, first: 2, last: 4, appended: 2 })
    expect(screen.getByText('adds 2 days to the trip')).toBeInTheDocument()
  })

  it('words add_stay in German', async () => {
    await stay({ name: 'Lissabon', nights: 3, first: 2, last: 4, appended: 1 }, 'de')
    expect(screen.getByText('3 Nächte in Lissabon (Tage 2-4)')).toBeInTheDocument()
    expect(screen.getByText('fügt der Reise 1 Tag hinzu')).toBeInTheDocument()
  })

  it('shows the add_transport label with mode, date and local times with +1', async () => {
    await transport()
    expect(screen.getByText('Train Berlin to Paris, 05/05/2027 10:00 PM-08:10 AM (+1)')).toBeInTheDocument()
  })

  it('words add_transport in German with 24 h times', async () => {
    await transport({ mode: 'flight' }, 'de')
    expect(screen.getByText('Flug Berlin nach Paris, 05.05.2027 22:00-08:10 (+1)')).toBeInTheDocument()
  })

  it('shows the estimated badge only for estimated times', async () => {
    const { unmount } = await transport()
    expect(screen.queryByText('Estimated times')).not.toBeInTheDocument()
    unmount()
    await transport({ estimated: true })
    expect(screen.getByText('Estimated times')).toBeInTheDocument()
  })
})

describe('ProposalCard new end date', () => {
  const TRIP = 'trip-1'
  const seed = (start_date: string | null, count = 3) =>
    seedItinerary(
      { id: TRIP, title: 'T', start_date },
      'editor',
      Array.from({ length: count }, (_, i) => ({
        id: `d${i}`,
        trip_id: TRIP,
        position: i,
        title: null,
        notes: null,
        overnight_stop_id: null,
        version: 1,
        stops: [],
      })),
    )
  const stays = (appended: number[]) =>
    appended.map((a, i) => ({
      op: 'add_stay',
      label: 'x',
      code: 'add_stay',
      params: { name: `P${i}`, nights: 2, first: 1, last: 2, appended: a },
    }))
  const view = async (appended: number[], state: 'pending' | 'confirmed' = 'pending', language: 'en' | 'de' = 'en') =>
    await renderWithI18n(
      <ProposalCard summary="x" ops={stays(appended)} tripId={TRIP} state={state} canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
      { language },
    )

  it('names the new end date of the trip', async () => {
    await seed('2027-05-01') // 3 days: ends 2027-05-03
    await view([2])
    expect(await screen.findByText('adds 2 days, the trip then ends 05/05/2027')).toBeInTheDocument()
  })

  it('accumulates the appended days of earlier stays in the card', async () => {
    await seed('2027-05-01')
    await view([2, 1])
    expect(await screen.findByText('adds 2 days, the trip then ends 05/05/2027')).toBeInTheDocument()
    expect(screen.getByText('adds 1 day, the trip then ends 05/06/2027')).toBeInTheDocument()
  })

  it('words it in German', async () => {
    await seed('2027-05-01')
    await view([2], 'pending', 'de')
    expect(await screen.findByText('fügt 2 Tage hinzu, die Reise endet dann am 05.05.2027')).toBeInTheDocument()
  })

  it('shows no date without a trip start date', async () => {
    await seed(null)
    await view([2])
    expect(await screen.findByText('adds 2 days to the trip')).toBeInTheDocument()
    expect(screen.queryByText(/ends/)).not.toBeInTheDocument()
  })

  it('shows no date once the proposal is confirmed', async () => {
    await seed('2027-05-01')
    await view([2], 'confirmed')
    expect(await screen.findByText('adds 2 days to the trip')).toBeInTheDocument()
  })
})

describe('ProposalCard per-op selection and preview', () => {
  const ops: ProposalOp[] = [
    { op: 'add_stop', label: 'Add Porto' },
    { op: 'add_stop', label: 'Add Braga' },
    { op: 'remove_stop', label: 'Remove Cascais' },
  ]
  const warning = (code: string, message: string, params: Record<string, unknown> = {}) => ({ code, severity: 'warning', message, params })
  const previewOut = {
    mode: 'drive',
    op_indexes: [0, 1, 2],
    unsimulated_op_indexes: [],
    days: [
      {
        day_id: 'd1',
        day_number: 1,
        stops_before: 2,
        stops_after: 3,
        minutes_before: 60,
        minutes_after: 150,
        warnings_added: [warning('no_overnight', 'Day 1 has no place to sleep.', { day: 1 })],
        warnings_cleared: [warning('closed', 'Cafe is closed.', { name: 'Cafe', date: '2026-07-01', time: '10:00' })],
        route: [{ mode: 'drive', estimated: false, geometry: [[-9, 38], [-8, 41]] }],
      },
    ],
    added_stops: [{ op_index: 0, stop_id: null, day_id: 'd1', name: 'Porto', lat: 41, lon: -8 }],
    removed_stops: [{ op_index: 2, stop_id: 's9', day_id: 'd1', name: 'Cascais', lat: 38, lon: -9 }],
    moved_stops: [{ op_index: 1, stop_id: 's5', day_id: 'd1', name: 'Sintra', lat: 38.8, lon: -9.4, from_day_id: 'd1', from_position: 0, to_position: 1 }],
  }
  const open = async (props: { canConfirm?: boolean; onConfirm?: (i?: number[]) => void; language?: 'en' | 'de' } = {}) =>
    await renderWithI18n(
      <ProposalCard
        messageId="m1"
        summary="Changes"
        ops={ops}
        state="pending"
        canConfirm={props.canConfirm ?? true}
        busy={false}
        error={null}
        onConfirm={props.onConfirm ?? vi.fn()}
        onReject={vi.fn()}
      />,
      { language: props.language },
    )

  afterEach(() => {
    vi.unstubAllGlobals()
    setPreview(null)
  })

  it('shows a ticked checkbox per op for editors and none for viewers', async () => {
    stubApi({})
    await open()
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    screen.getAllByRole('checkbox').forEach((c) => expect(c).toBeChecked())
  })

  it('shows no checkboxes to viewers', async () => {
    stubApi({})
    await open({ canConfirm: false })
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('confirms only the ticked op indexes', async () => {
    stubApi({})
    const onConfirm = vi.fn()
    await open({ onConfirm })
    await userEvent.click(screen.getByRole('checkbox', { name: 'Add Braga' }))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledWith([0, 2])
  })

  it('disables Confirm when no op is ticked', async () => {
    stubApi({})
    await open()
    for (const c of screen.getAllByRole('checkbox')) await userEvent.click(c)
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled()
  })

  it('fetches the preview for the ticked subset and publishes it to the map', async () => {
    const calls = stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(previewOut) })
    await open()
    await waitFor(() => expect(getSnapshot().preview).not.toBeNull())
    expect(calls[0].key).toBe('GET /api/chat-messages/m1/preview?ops=0%2C1%2C2')
    expect(getSnapshot().preview).toMatchObject({
      added: [{ lat: 41, lon: -8, name: 'Porto' }],
      removed: ['s9'],
      movedIds: ['s5'],
      routes: [{ type: 'LineString', coordinates: [[-9, 38], [-8, 41]] }],
    })
  })

  it('refetches the subset when a checkbox changes', async () => {
    const calls = stubApi({
      'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(previewOut),
      'GET /api/chat-messages/m1/preview?ops=0%2C2': () => Response.json({ ...previewOut, op_indexes: [0, 2] }),
    })
    await open()
    await waitFor(() => expect(getSnapshot().preview).not.toBeNull())
    await userEvent.click(screen.getByRole('checkbox', { name: 'Add Braga' }))
    await waitFor(() => expect(calls.some((c) => c.key.endsWith('ops=0%2C2'))).toBe(true))
  })

  it('renders the before/after summary with added and cleared warnings in English', async () => {
    stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(previewOut) })
    await open()
    expect(await screen.findByText(/2 → 3 stops/)).toBeInTheDocument()
    expect(screen.getByText(/→ 2 h 30/)).toBeInTheDocument()
    expect(screen.getByText('Day 1 has no place to sleep.')).toBeInTheDocument()
    expect(screen.getByText('Cafe is closed.')).toBeInTheDocument()
  })

  it('renders the summary and warnings in German', async () => {
    stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(previewOut) })
    await open({ language: 'de' })
    expect(await screen.findByText(/2 → 3 Stopps/)).toBeInTheDocument()
    expect(screen.queryByText('Day 1 has no place to sleep.')).toBeNull()
    expect(screen.getByText(/Neue Warnungen/)).toBeInTheDocument()
    expect(screen.getByText(/Behobene Warnungen/)).toBeInTheDocument()
  })

  it('keeps the card usable and hides only the summary when the preview fails', async () => {
    const calls = stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json({ code: 'rate_limited', message: 'x' }, { status: 429 }) })
    const onConfirm = vi.fn()
    await open({ onConfirm })
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText(/stops/)).toBeNull()
    expect(getSnapshot().preview).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledWith(undefined)
  })

  it('clears the map preview when it unmounts', async () => {
    stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(previewOut) })
    const { unmount } = await open()
    await waitFor(() => expect(getSnapshot().preview).not.toBeNull())
    unmount()
    expect(getSnapshot().preview).toBeNull()
  })

  it('labels the time as drive time, in a status region, and hides an unchanged time', async () => {
    stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(previewOut) })
    await open()
    expect(await screen.findByText(/Drive time 1 h → 2 h 30/)).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'What changes' })).toBeInTheDocument()
  })

  it('names walking time in German and omits the time when it is unchanged', async () => {
    const same = { ...previewOut, mode: 'walk', days: [{ ...previewOut.days[0], minutes_after: 60 }] }
    stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(same) })
    await open({ language: 'de' })
    expect(await screen.findByText(/2 → 3 Stopps/)).toBeInTheDocument()
    expect(screen.queryByText(/Gehzeit/)).toBeNull()
  })

  it('keeps the summary mounted and marked busy while a refetch is pending', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    stubApi({
      'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json(previewOut),
      'GET /api/chat-messages/m1/preview?ops=0%2C2': () => gate.then(() => Response.json(previewOut)) as unknown as Response,
    })
    await open()
    await screen.findByText(/2 → 3 stops/)
    await userEvent.click(screen.getByRole('checkbox', { name: 'Add Braga' }))
    await waitFor(() => expect(screen.getByRole('status', { name: 'What changes' })).toHaveAttribute('aria-busy', 'true'))
    expect(screen.getByText(/2 → 3 stops/)).toBeInTheDocument()
    release()
    await waitFor(() => expect(screen.getByRole('status', { name: 'What changes' })).toHaveAttribute('aria-busy', 'false'))
  })

  it('mounts an empty status region while pending and shows no block for an empty preview', async () => {
    stubApi({ 'GET /api/chat-messages/m1/preview?ops=0%2C1%2C2': () => Response.json({ ...previewOut, days: [], unsimulated_op_indexes: [] }) })
    await open()
    const region = screen.getByRole('status', { name: 'What changes' })
    expect(region).toBeEmptyDOMElement()
    await waitFor(() => expect(getSnapshot().preview).not.toBeNull())
    expect(region).toBeEmptyDOMElement()
    expect(region).not.toHaveClass('proposal__preview--filled')
  })

  it('explains the disabled Confirm when nothing is ticked', async () => {
    stubApi({})
    await open()
    expect(screen.queryByText('Select at least one change to confirm.')).toBeNull()
    for (const c of screen.getAllByRole('checkbox')) await userEvent.click(c)
    const hint = screen.getByText('Select at least one change to confirm.')
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveAttribute('aria-describedby', hint.id)
  })

  it('disables the checkboxes while confirm or reject is in flight', async () => {
    stubApi({})
    await renderWithI18n(
      <ProposalCard messageId="m1" summary="x" ops={ops} state="pending" canConfirm busy error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
    )
    screen.getAllByRole('checkbox').forEach((c) => expect(c).toBeDisabled())
  })

  it('does not fetch before the card is reported in view', async () => {
    const observe = vi.fn()
    vi.stubGlobal('IntersectionObserver', class { observe = observe; disconnect = vi.fn() })
    const calls = stubApi({})
    await open()
    await new Promise((r) => setTimeout(r, 350))
    expect(observe).toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })
})

// The Undo button only appears after the card reads the seeded rows from the local store (a Dexie read
// then a live-query re-render), so the Undo waits use the local-store budget.
describe('ProposalCard applied ops and Undo', () => {
  const TRIP_ID = 'tu'
  // A fresh message id per render: the 'undone' meta of an earlier test's late write cannot mark a later card.
  let messageSeq = 0
  const ops: ProposalOp[] = [
    { op: 'add_stop', label: 'Add Porto' },
    { op: 'add_stop', label: 'Add Braga' },
  ]
  const applied = (undo: ProposalApplied['undo'] = [{ table: 'stops', id: 's2', base_version: 5, deleted: true, data: {} }]): ProposalApplied => ({
    op_indexes: [0],
    undo,
    days: [{ day_id: 'd1', version: 3, lodging_id: null, stops: [{ id: 's2', version: 5 }] }],
  })
  const seed = async () => {
    await db.clearAll()
    await db.memberships.put({ trip_id: TRIP_ID, role: 'editor' })
    await db.trips.put({ id: TRIP_ID, version: 1, deleted_at: null } as SyncedRow)
    await db.days.put({ id: 'd1', trip_id: TRIP_ID, version: 3, lodging_id: null, position: 0, deleted_at: null } as SyncedRow)
    await db.stops.put({ id: 's2', day_id: 'd1', version: 5, position: 0, deleted_at: null } as SyncedRow)
  }
  const view = async (a: ProposalApplied | null | undefined, language: 'en' | 'de' = 'en') =>
    await renderWithI18n(
      <ProposalCard messageId={`m${++messageSeq}`} summary="x" ops={ops} tripId={TRIP_ID} state="confirmed" applied={a} canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
      { language },
    )
  // Undo calls syncNow when online: a real sync would run on after the test and touch the shared store.
  beforeEach(() => {
    vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
  })
  afterEach(() => vi.restoreAllMocks())

  it('marks the ops that were not applied', async () => {
    await seed()
    await view(applied())
    expect(await screen.findByText('Not applied')).toBeInTheDocument()
    expect(screen.getAllByText('Not applied')).toHaveLength(1)
    expect(screen.getByText('Add Braga').closest('li')).toContainElement(screen.getByText('Not applied'))
  })

  it('shows Undo while the touched rows still match', async () => {
    await seed()
    await view(applied())
    expect(await screen.findByRole('button', { name: 'Undo' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
  })

  it('shows no Undo without an undo plan', async () => {
    await seed()
    await view(applied(null))
    await screen.findByText('Applied')
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('hides Undo once a touched day changed', async () => {
    await seed()
    await db.days.update('d1', { version: 4 })
    await view(applied())
    await screen.findByText('Applied')
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('undoes through the outbox and shows the undone state', async () => {
    await seed()
    await view(applied())
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByText(/^Undone/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    expect(await db.outbox.get('stops:s2')).toMatchObject({ base_version: 5, deleted: true })
  })

  it('says the undo was refused instead of claiming it was undone', async () => {
    await seed()
    await db.setMeta(`assistantUndo:m${messageSeq + 1}`, true)
    await db.setMeta('undoRefused:stops:s2', true)
    await db.bookings.put({ id: 'b1', stop_id: 's2', version: 1, deleted_at: null } as never)
    await view(applied())
    expect(await screen.findByText('Not undone. Something was added or changed since.', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByText(/^Undone/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('shows the refusal and offers Undo again once the added content is gone', async () => {
    await seed()
    await db.setMeta(`assistantUndo:m${messageSeq + 1}`, true)
    await db.setMeta(`undoRefusedGroup:m${messageSeq + 1}`, true)
    await db.setMeta('undoRefused:stops:s2', true)
    await view(applied())
    const retry = await screen.findByRole('button', { name: 'Undo' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(screen.getByText('Not undone. Something was added or changed since.')).toBeInTheDocument()
    await userEvent.click(retry)
    expect(await screen.findByText(/^Undone/)).toBeInTheDocument()
    expect(await db.outbox.get('stops:s2')).toMatchObject({ deleted: true })
  })

  const refusedWith = async (code: unknown) => {
    await seed()
    await db.setMeta(`assistantUndo:m${messageSeq + 1}`, true)
    await db.setMeta(`undoRefusedGroup:m${messageSeq + 1}`, code)
  }

  it('says the member can no longer edit after a forbidden refusal and offers no Undo', async () => {
    await refusedWith('forbidden')
    await view(applied())
    expect(await screen.findByText('Not undone. You can no longer edit this trip. Nothing was removed.', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('says part of the change no longer exists after a not_found refusal and offers no Undo', async () => {
    await refusedWith('not_found')
    await view(applied())
    expect(await screen.findByText('Not undone. Part of this change no longer exists.', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('offers no Undo to a viewer even when the refusal was about added content', async () => {
    await refusedWith('undo_has_content')
    await db.memberships.put({ trip_id: TRIP_ID, role: 'viewer' })
    await view(applied())
    expect(await screen.findByText('Not undone. Something was added or changed since.', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('says the undo waits for a connection when offline', async () => {
    await seed()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await view(applied())
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByText('Undone. Syncs when you are back online.')).toBeInTheDocument()
  })

  it('keeps a mounted empty status region and moves focus to its text after Undo', async () => {
    await seed()
    await view(applied())
    const button = await screen.findByRole('button', { name: 'Undo' }, { timeout: LOCAL_WRITE_TIMEOUT })
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    await userEvent.click(button)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Undone/))
    expect(screen.getByRole('status')).toBe(status)
    await waitFor(() => expect(status).toHaveFocus())
  })

  it('shows an Undoing state while the undo runs', async () => {
    await seed()
    let release: () => void = () => undefined
    const put = vi.spyOn(db.outbox, 'put').mockImplementation(() => new Promise((r) => (release = () => r('k' as never))) as never)
    await view(applied())
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(screen.getByRole('status')).toHaveTextContent('Undoing…')
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-busy', 'true')
    // release is only wired once put ran; under load it can still be the no-op, which would hang the undo.
    await waitFor(() => expect(put).toHaveBeenCalled())
    release()
    // runUndo goes on after release (it may end undone or failed, the mocked put runs inside a Dexie transaction): let it settle so it cannot write into the next test's seeded store.
    await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent('Undoing…'))
  })

  it('words Undo in German', async () => {
    await seed()
    // The helper starts the language switch without awaiting it; finish it first so load cannot reorder it.
    await i18n.changeLanguage('de')
    await view(applied(), 'de')
    expect(await screen.findByRole('button', { name: 'Rückgängig' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
  })
})

describe('ProposalCard expense and packing details', () => {
  const view = async (op: { code: string; params: Record<string, unknown> }, language: 'en' | 'de' = 'en') =>
    await renderWithI18n(
      <ProposalCard
        summary="x"
        ops={[{ op: 'x', label: 'fallback', ...op } as never]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
      { language },
    )

  it('names each member of an exact split with the amount, plus day and note', async () => {
    await view({
      code: 'add_expense_split',
      params: {
        amount: '42.50',
        currency: 'EUR',
        category: 'food',
        date: '2026-11-10',
        payer: 'Ana',
        split: 'exact',
        day: 2,
        note: 'Tapas',
        shares: [
          { user_id: 'u1', name: 'Ana', amount: '40.00' },
          { user_id: 'u2', name: 'Ben', amount: '2.50' },
        ],
      },
    })
    expect(screen.getByText('Ana: €40.00')).toBeInTheDocument()
    expect(screen.getByText('Ben: €2.50')).toBeInTheDocument()
    expect(screen.getByText('Day 2')).toBeInTheDocument()
    expect(screen.getByText('Note: Tapas')).toBeInTheDocument()
  })

  it('shows the weight of a shares split in German', async () => {
    await view(
      {
        code: 'add_expense_split',
        params: {
          amount: '10.00', currency: 'EUR', category: 'food', date: '2026-11-10', payer: 'Ana', split: 'shares',
          shares: [{ user_id: 'u1', name: 'Ana', weight: 3 }],
        },
      },
      'de',
    )
    expect(screen.getByText('Ana: Gewicht 3')).toBeInTheDocument()
  })

  it('lists all 12 packing items before Confirm', async () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ title: `Thing ${i + 1}` }))
    await view({ code: 'add_checklist_items', params: { count: 12, names: 'Thing 1, Thing 2, Thing 3, Thing 4, Thing 5, ...', items } })
    for (const item of items) expect(screen.getByText(item.title)).toBeInTheDocument()
    expect(screen.getByText('Show all 12 items')).toBeInTheDocument()
  })
})

describe('ProposalCard localized amounts and item counts', () => {
  const op = (params: Record<string, unknown>) => [{ op: 'x', label: 'fallback', code: 'add_expense_split', params } as never]
  const base = { amount: '1234.50', currency: 'EUR', category: 'food', date: '2026-11-10', payer: 'Ana', split: 'exact' }
  it('formats share amounts per UI language', async () => {
    await renderWithI18n(
      <ProposalCard summary="x" ops={op({ ...base, shares: [{ user_id: 'u1', name: 'Ana', amount: '1234.50' }] })} state="pending" canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
      { language: 'de' },
    )
    expect(screen.getByText(/^Ana: 1\.234,50\s€$/)).toBeInTheDocument()
  })
  it('uses the singular for one packing item', async () => {
    await renderWithI18n(
      <ProposalCard summary="x" ops={[{ op: 'x', label: 'f', code: 'add_checklist_items', params: { count: 1, names: 'Hat', items: [{ title: 'Hat' }] } } as never]} state="pending" canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
    )
    expect(screen.getByText('Show the item')).toBeInTheDocument()
  })
})

describe('ProposalCard stays and their transport', () => {
  const ops: ProposalOp[] = [
    { op: 'add_stay', label: 'x', code: 'add_stay', params: { name: 'Lisbon', nights: 2, first: 1, last: 2, appended: 0 } },
    { op: 'add_stay', label: 'x', code: 'add_stay', params: { name: 'Porto', nights: 3, first: 3, last: 5, appended: 0 } },
    {
      op: 'add_transport',
      label: 'x',
      code: 'add_transport',
      params: { mode: 'train', from: 'Lisbon', to: 'Porto', departs: '2027-05-02T09:00', arrives: '2027-05-02T12:00', stay_ops: [0, 1], estimated: false },
    },
  ]
  const render = async (onConfirm = vi.fn(), language: 'en' | 'de' = 'en') => {
    await renderWithI18n(
      <ProposalCard summary="x" ops={ops} state="pending" canConfirm busy={false} error={null} onConfirm={onConfirm} onReject={vi.fn()} />,
      { language },
    )
    return onConfirm
  }

  it('unticks the transport of an unticked stay with a note and confirms only the rest', async () => {
    const onConfirm = await render()
    await userEvent.click(screen.getByRole('checkbox', { name: /Lisbon for 2 nights/ }))
    const train = screen.getByRole('checkbox', { name: /Train Lisbon to Porto/ })
    expect(train).not.toBeChecked()
    expect(train).toBeDisabled()
    expect(screen.getByText('Unticked because its stay is unticked.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledWith([1])
  })

  it('ticks the transport again when the stay is ticked again', async () => {
    const onConfirm = await render()
    const lisbon = screen.getByRole('checkbox', { name: /Lisbon for 2 nights/ })
    await userEvent.click(lisbon)
    const train = screen.getByRole('checkbox', { name: /Train Lisbon to Porto/ })
    expect(train).not.toBeChecked()
    expect(train).toBeDisabled()
    expect(screen.getByText('Unticked because its stay is unticked.')).toBeInTheDocument()
    await userEvent.click(lisbon)
    expect(screen.getByRole('checkbox', { name: /Train Lisbon to Porto/ })).toBeChecked()
    expect(screen.queryByText('Unticked because its stay is unticked.')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledWith(undefined)
  })

  it('words the note in German', async () => {
    await render(vi.fn(), 'de')
    await userEvent.click(screen.getByRole('checkbox', { name: /2 Nächte in Lisbon/ }))
    expect(screen.getByText('Abgewählt, weil der zugehörige Ort abgewählt ist.')).toBeInTheDocument()
  })
})
