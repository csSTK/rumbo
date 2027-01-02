import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { stubApi } from '../assistant/testUtil'
import { useDays, useSyncablePendingChanges } from '../trips/hooks'
import { writeAddStop } from '../trips/local'
import { BudgetIdeas } from './BudgetIdeas'

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await db.clearAll()
})

const ai = (status: string) => () =>
  Response.json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }] })
const HINTS = '/api/trips/t1/days/d1/hints'
const poi = {
  id: 'poi-hostel', name: 'Sintra Hostel', longitude: -9.3, latitude: 38.8, address: null, country_code: 'PT',
  timezone: 'Europe/Lisbon', category: 'hostel', opening_hours: null, details: {},
}
const hints = {
  anchor: { name: 'Sintra', longitude: -9.3, latitude: 38.8 },
  options: [poi],
  links: [
    { kind: 'accommodation', provider: 'hostelworld', label: 'Hostels on Hostelworld', url: 'https://www.hostelworld.com/s?q=Sintra' },
    { kind: 'transport', provider: 'rome2rio', label: 'Routes on Rome2rio', url: 'javascript:alert(1)' },
  ],
}

function setup(handlers: Parameters<typeof stubApi>[0], canEdit = true) {
  const calls = stubApi({ [`GET ${HINTS}`]: () => Response.json(hints), 'GET /api/ai-settings': ai('valid'), ...handlers })
  const onAdd = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <BudgetIdeas tripId="t1" dayId="d1" canEdit={canEdit} onAdd={onAdd} />
    </QueryClientProvider>,
  )
  return { calls, onAdd }
}

describe('BudgetIdeas', () => {
  it('shows OSM options and allowlisted links without any AI key', async () => {
    setup({ 'GET /api/ai-settings': ai('invalid') })
    expect(await screen.findByText('Sintra Hostel')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: /Hostels on Hostelworld/ })
    expect(link).toHaveAttribute('href', 'https://www.hostelworld.com/s?q=Sintra')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.queryByRole('link', { name: /Rome2rio/ })).toBeNull() // non-http(s) never rendered
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Get AI ideas' })).toBeNull()
  })

  it('adds an option as a sleep stop', async () => {
    const { onAdd } = setup({})
    await userEvent.click(await screen.findByRole('button', { name: 'Add Sintra Hostel as stop' }))
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-hostel' }), 'sleep')
  })

  it('announces an added option with the POI search status text', async () => {
    await db.trips.put({ id: 't1', version: 1, deleted_at: null } as never)
    await db.days.bulkPut([
      { id: 'd0', version: 1, deleted_at: null, trip_id: 't1', position: 0 } as never,
      { id: 'd1', version: 1, deleted_at: null, trip_id: 't1', position: 1 } as never,
    ])
    // The day number comes from the component's own days live query. Hold the hints back until a
    // probe on the same query (subscribed after the component, so read after it) has its data:
    // the button then only appears once the component can announce the day.
    let release!: () => void
    const daysRead = new Promise<void>((resolve) => (release = resolve))
    const { onAdd } = setup({ [`GET ${HINTS}`]: async () => (await daysRead, Response.json(hints)) })
    const probe = renderHook(() => useDays('t1'))
    await waitFor(() => expect(probe.result.current).toHaveLength(2), { timeout: LOCAL_WRITE_TIMEOUT })
    await act(async () => release())
    await userEvent.click(await screen.findByRole('button', { name: 'Add Sintra Hostel as stop' }))
    expect(await screen.findByRole('status', undefined, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('Added Sintra Hostel to Day 2.')
    expect(onAdd).toHaveBeenCalledTimes(1)
  })

  it('does not offer adding to viewers', async () => {
    setup({}, false)
    await screen.findByText('Sintra Hostel')
    expect(screen.queryByRole('button', { name: 'Add Sintra Hostel as stop' })).toBeNull()
  })

  it('shows the place kind as a label, not the raw OSM value', async () => {
    setup({
      [`GET ${HINTS}`]: () =>
        Response.json({
          ...hints,
          options: [
            { ...poi, id: 'g1', name: 'Casa Azul', category: 'guest_house' },
            { ...poi, id: 'c1', name: 'Pinhal Camp', category: 'campsite' },
          ],
        }),
    })
    expect(await screen.findByText('Casa Azul')).toBeInTheDocument()
    expect(screen.getByText('Guest house')).toBeInTheDocument()
    expect(screen.getByText('Campsite')).toBeInTheDocument()
    expect(screen.queryByText('guest_house')).toBeNull()
    expect(screen.queryByText('campsite')).toBeNull()
  })

  it('shows a generic label for an unknown kind', async () => {
    setup({
      [`GET ${HINTS}`]: () => Response.json({ ...hints, options: [{ ...poi, category: 'some_new_osm_kind' }] }),
    })
    expect(await screen.findByText('Sintra Hostel')).toBeInTheDocument()
    expect(screen.getByText('Place to stay')).toBeInTheDocument()
    expect(screen.queryByText('some_new_osm_kind')).toBeNull()
  })

  it('loads AI hints only on demand and renders safe links', async () => {
    const { calls } = setup({
      [`POST ${HINTS}/ai`]: () =>
        Response.json({
          ai: true,
          fallback_reason: null,
          hints: [
            { text: 'Night bus to Porto is cheapest', kind: 'transport', url: 'https://www.flixbus.com/x' },
            { text: 'Bad link idea', kind: 'general', url: 'javascript:alert(1)' },
          ],
        }),
    })
    await screen.findByText('Sintra Hostel')
    expect(calls.some((c) => c.key.startsWith('POST'))).toBe(false)
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByText('Night bus to Porto is cheapest')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open link/ })).toHaveAttribute('href', 'https://www.flixbus.com/x')
    expect(screen.getAllByRole('link', { name: /Open link/ })).toHaveLength(1)
  })

  it('says so when the AI fell back', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => Response.json({ ai: false, fallback_reason: 'limit', hints: [] }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Daily AI limit reached.')
  })

  it('shows a rate-limit message when the hints request gets a 429', async () => {
    setup({ [`GET ${HINTS}`]: () => Response.json({ code: 'rate_limited', message: 'Too many POI searches' }, { status: 429 }) })
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many searches. Try again in a minute.')
  })

  it('shows the rate-limit message, not the AI error, when the AI request gets a 429', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => Response.json({ code: 'rate_limited', message: 'Too many POI searches' }, { status: 429 }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Too many searches. Try again in a minute.')
  })

  it('says ideas need a connection and makes no request offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const { calls } = setup({})
    await act(async () => {})
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByRole('region', { name: 'Budget ideas' })).toHaveTextContent('Ideas need a connection.')
    expect(calls).toHaveLength(0)
  })

  it('says there are no ideas when there are no options, no links and no AI key', async () => {
    setup({
      [`GET ${HINTS}`]: () => Response.json({ anchor: null, options: [], links: [] }),
      'GET /api/ai-settings': ai('invalid'),
    })
    expect(await screen.findByText('No ideas for this day yet.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Get AI ideas' })).toBeNull()
  })

  it('has no AI button when the AI settings request fails', async () => {
    setup({ 'GET /api/ai-settings': () => Response.json({ code: 'nf', message: 'x' }, { status: 404 }) })
    await screen.findByText('Sintra Hostel')
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Get AI ideas' })).toBeNull()
  })

  it('says so when the AI has no ideas', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => Response.json({ ai: true, fallback_reason: null, hints: [] }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('No ideas this time.')
  })

  it('announces the pending AI request', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => new Promise<Response>(() => {}) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Thinking')
  })

  it('refetches the hints once an added stop has synced', async () => {
    const { calls } = setup({})
    const probe = renderHook(() => useSyncablePendingChanges())
    await screen.findByText('Sintra Hostel')
    const hintGets = () => calls.filter((c) => c.key === `GET ${HINTS}`).length
    expect(hintGets()).toBe(1)
    await writeAddStop(db, 'd1', { id: 'place-1', name: 'Pena', longitude: -9.39, latitude: 38.78, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'attraction' } as never, 'sleep')
    expect(hintGets()).toBe(1) // local write alone does not touch the server-side hints
    await waitFor(() => expect(probe.result.current).toBeGreaterThan(0)) // the pending count was seen above 0 before the drain
    await db.outbox.clear() // the sync engine pushed the stop and removed its outbox entry
    await waitFor(() => expect(hintGets()).toBe(2))
  })

  it('refetches the hints when an edit syncs while another entry is quarantined', async () => {
    const { calls } = setup({})
    await screen.findByText('Sintra Hostel')
    const hintGets = () => calls.filter((c) => c.key === `GET ${HINTS}`).length
    // A stuck entry the server keeps refusing stays in the outbox.
    await db.outbox.put({ key: 'stops:stuck', table: 'stops', id: 'stuck', base_version: 1, deleted: false, data: {}, rev: 1, quarantined: true })
    await writeAddStop(db, 'd1', { id: 'place-1', name: 'Pena', longitude: -9.39, latitude: 38.78, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'attraction' } as never, 'sleep')
    await waitFor(async () => expect(await db.outbox.count()).toBe(2))
    const before = hintGets()
    await db.outbox.filter((e) => !e.quarantined).delete() // the sync pushed the new edit
    await waitFor(() => expect(hintGets()).toBeGreaterThan(before))
  })

  it('refetches the hints once, when the last syncable edit of a drain lands', async () => {
    const { calls } = setup({})
    await screen.findByText('Sintra Hostel')
    const hintGets = () => calls.filter((c) => c.key === `GET ${HINTS}`).length
    await db.outbox.put({ key: 'stops:stuck', table: 'stops', id: 'stuck', base_version: 1, deleted: false, data: {}, rev: 1, quarantined: true })
    const place = (id: string) =>
      ({ id, name: id, longitude: -9.39, latitude: 38.78, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'attraction' }) as never
    await writeAddStop(db, 'd1', place('place-1'), 'sleep')
    await writeAddStop(db, 'd1', place('place-2'), 'sleep')
    await waitFor(async () => expect(await db.outbox.count()).toBe(3))
    const before = hintGets()
    const [first, second] = (await db.outbox.toArray()).filter((e) => !e.quarantined && !e.conflict)
    await db.outbox.delete(first.key) // one of two syncable edits pushed: still draining
    await new Promise((r) => setTimeout(r, 20))
    expect(hintGets()).toBe(before)
    await db.outbox.delete(second.key) // the last one: the drain is done
    await waitFor(() => expect(hintGets()).toBe(before + 1))
    await new Promise((r) => setTimeout(r, 20))
    expect(hintGets()).toBe(before + 1)
  })

  it('shows a single "Thinking" while the AI request is pending', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => new Promise<Response>(() => {}) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Thinking')
    expect(screen.getAllByText('Thinking')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Get AI ideas' })).toBeDisabled()
  })
})

describe('BudgetIdeas loading and retry', () => {
  it('shows a spinner while the hints load', async () => {
    setup({ [`GET ${HINTS}`]: () => new Promise<Response>(() => {}) as unknown as Response })
    expect(await screen.findByRole('status')).toHaveTextContent('Loading…')
  })

  it('shows an error and refetches the hints on Retry', async () => {
    let n = 0
    const { calls } = setup({
      [`GET ${HINTS}`]: () => (++n === 1 ? Response.json({ code: 'bad_gateway', message: 'x' }, { status: 502 }) : Response.json(hints)),
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load budget ideas.')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Sintra Hostel')).toBeInTheDocument()
    expect(calls.filter((c) => c.key === `GET ${HINTS}`).length).toBeGreaterThanOrEqual(2)
  })
})

describe('BudgetIdeas overnight parking', () => {
  it('shows the overnight parking kind as a label', async () => {
    stubApi({
      [`GET ${HINTS}`]: () =>
        Response.json({ ...hints, options: [{ ...poi, id: 'p1', name: 'Praia Stellplatz', category: 'overnight_parking' }] }),
      'GET /api/ai-settings': ai('invalid'),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BudgetIdeas tripId="t1" dayId="d1" canEdit={false} onAdd={vi.fn()} />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('Praia Stellplatz')).toBeInTheDocument()
    expect(screen.getByText('Overnight parking')).toBeInTheDocument()
    expect(screen.queryByText('overnight_parking')).toBeNull()
  })
})
