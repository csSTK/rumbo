import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { stubApi } from '../assistant/testUtil'
import { FixDay } from './FixDay'
import { run, TRIP } from './testUtil'

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const ai = (status: string) => () =>
  Response.json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }] })
const RUNS = `GET /api/trips/${TRIP}/planner-runs`
const POST_RUNS = `POST /api/trips/${TRIP}/planner-runs`

const reflowRun = (over = {}) =>
  run({
    id: 'rf1',
    kind: 'reflow',
    day_id: 'd1',
    prompt: '',
    proposal: {
      day_id: 'd1',
      day_version: 1,
      days: [
        {
          title: null,
          notes: null,
          stops: [{ name: 'Sintra', place_id: 'p1', unresolved: false, longitude: -9.3, latitude: 38.8, kind: 'sight', duration_minutes: 60, reason: 'Earlier, before the crowds' }],
        },
      ],
      assumptions: [],
      issues: [],
    } as never,
    ...over,
  })

function setup(handlers: Parameters<typeof stubApi>[0], role: 'owner' | 'editor' | 'viewer' = 'owner', dayId = 'd1') {
  const calls = stubApi({ 'GET /api/ai-settings': ai('valid'), [RUNS]: () => Response.json([]), ...handlers })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <FixDay tripId={TRIP} dayId={dayId} role={role} />
    </QueryClientProvider>,
  )
  return Object.assign(calls, { view, client })
}

describe('FixDay', () => {
  it('starts a reflow run for the day and shows progress', async () => {
    const running = reflowRun({ status: 'running', proposal: null })
    let started = false
    const calls = setup({
      [POST_RUNS]: () => ((started = true), Response.json(running, { status: 201 })),
      [RUNS]: () => Response.json(started ? [running] : []),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Fix this day' }))
    const post = calls.find((c) => c.key === POST_RUNS)!
    expect(JSON.parse(post.init!.body as string)).toEqual({ kind: 'reflow', day_id: 'd1' })
    expect(await screen.findByRole('status', { name: 'Fixing this day' })).toBeInTheDocument()
  })

  it('shows a proposed reflow for this day and applies it', async () => {
    const syncNow = vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
    const calls = setup({
      [RUNS]: () => Response.json([reflowRun()]),
      [`POST /api/trips/${TRIP}/planner-runs/rf1/apply`]: () => Response.json(reflowRun({ status: 'applied', applied_days: [0] })),
    })
    expect(await screen.findByText('Earlier, before the crowds')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Apply all' }))
    await vi.waitFor(() => expect(calls.some((c) => c.key.endsWith('/rf1/apply'))).toBe(true))
    await vi.waitFor(() => expect(syncNow).toHaveBeenCalled())
  })

  it('discards a proposal', async () => {
    const calls = setup({
      [RUNS]: () => Response.json([reflowRun()]),
      [`POST /api/trips/${TRIP}/planner-runs/rf1/discard`]: () => Response.json(reflowRun({ status: 'discarded' })),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Discard draft' }))
    await vi.waitFor(() => expect(calls.some((c) => c.key.endsWith('/rf1/discard'))).toBe(true))
    expect(await screen.findByRole('button', { name: 'Fix this day' })).toBeInTheDocument()
  })

  it('ignores proposals for other days', async () => {
    setup({ [RUNS]: () => Response.json([reflowRun({ day_id: 'other', proposal: { ...reflowRun().proposal, day_id: 'other' } })]) })
    expect(await screen.findByRole('button', { name: 'Fix this day' })).toBeInTheDocument()
    expect(screen.queryByText('Earlier, before the crowds')).toBeNull()
  })

  it('shows why a start failed', async () => {
    setup({ [POST_RUNS]: () => Response.json({ code: 'AI_DAILY_LIMIT', message: 'limit' }, { status: 429 }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Fix this day' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Daily AI limit reached.')
  })

  it('shows a failed fix started elsewhere, only for its day, from the server day_id', async () => {
    const failing = reflowRun({ id: 'rf9', status: 'failed', proposal: null, error: 'The AI timed out.' })
    setup({ [RUNS]: () => Response.json([failing]) })
    expect(await screen.findByText('The AI timed out.')).toBeInTheDocument()

    cleanup()
    setup({ [RUNS]: () => Response.json([failing]) }, 'owner', 'd2')
    expect(await screen.findByRole('button', { name: 'Fix this day' })).toBeInTheDocument()
    expect(screen.queryByText('The AI timed out.')).toBeNull()
  })

  it('shows a failed fix through RunError, with a settings link for a key error', async () => {
    const failing = reflowRun({ id: 'rf9', status: 'failed', error: 'Your AI key was removed.', error_code: 'ai_key_removed' })
    stubApi({ 'GET /api/ai-settings': ai('valid'), [RUNS]: () => Response.json([failing]) })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const root = createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>
          <FixDay tripId={TRIP} dayId="d1" role="owner" />
        </QueryClientProvider>
      ),
    })
    const router = createRouter({
      routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '/settings/ai' })]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })
    render(<RouterProvider router={router} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your AI key was removed.')
    expect(screen.getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '/settings/ai')
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
  })

  it('dismisses a failed fix by discarding it, without localStorage', async () => {
    const failing = reflowRun({ id: 'rf9', status: 'failed', proposal: null, error: 'The AI timed out.' })
    let discarded = false
    const calls = setup({
      [RUNS]: () => Response.json(discarded ? [{ ...failing, status: 'discarded' }] : [failing]),
      [`POST /api/trips/${TRIP}/planner-runs/rf9/discard`]: () => ((discarded = true), Response.json({ ...failing, status: 'discarded' })),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    await vi.waitFor(() => expect(calls.some((c) => c.key.endsWith('/rf9/discard'))).toBe(true))
    await vi.waitFor(() => expect(screen.queryByText('The AI timed out.')).toBeNull())
    expect(localStorage.length).toBe(0)
    cleanup()
    setup({ [RUNS]: () => Response.json([{ ...failing, status: 'discarded' }]) })
    expect(await screen.findByRole('button', { name: 'Fix this day' })).toBeInTheDocument()
    expect(screen.queryByText('The AI timed out.')).toBeNull()
  })

  it('shows an error and keeps the failed fix when dismissing fails', async () => {
    const failing = reflowRun({ id: 'rf9', status: 'failed', proposal: null, error: 'The AI timed out.' })
    setup({
      [RUNS]: () => Response.json([failing]),
      [`POST /api/trips/${TRIP}/planner-runs/rf9/discard`]: () => Response.json({ code: 'internal', message: 'boom' }, { status: 500 }),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(await screen.findByText('Could not dismiss the fix.')).toBeInTheDocument()
    expect(screen.getByText('The AI timed out.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled()
  })

  it('shows an older proposal once the newer failure is discarded', async () => {
    const older = reflowRun({ id: 'rf1', created_at: '2026-11-09T10:00:00Z' })
    const newer = reflowRun({ id: 'rf2', status: 'discarded', proposal: null, created_at: '2026-11-09T11:00:00Z' })
    setup({ [RUNS]: () => Response.json([newer, older]) })
    expect(await screen.findByText('Earlier, before the crowds')).toBeInTheDocument()
  })

  it.each([
    ['a viewer', 'viewer', ai('valid')],
    ['an invalid key', 'owner', ai('invalid')],
  ])('is hidden for %s', async (_n, role, handler) => {
    setup({ 'GET /api/ai-settings': handler }, role as 'owner' | 'viewer')
    await act(async () => {})
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('button', { name: 'Fix this day' })).toBeNull()
  })
})

describe('FixDay place check', () => {
  it('shows the badge in a reflow review', async () => {
    const flagged = reflowRun()
    const stop = flagged.proposal!.days[0].stops[0]
    stop.check_place = 'name_mismatch'
    stop.alternatives = [{ place_id: 'alt-1', name: 'Sintra Palace', longitude: -9.39, latitude: 38.79, country: 'PT' }]
    setup({ [RUNS]: () => Response.json([flagged]) })
    expect(await screen.findByText('Check this place: name differs')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sintra Palace/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply all' })).toBeEnabled()
  })
})

describe('FixDay removed stops', () => {
  const localStop = (id: string, place_id: string) => ({ id, version: 1, deleted_at: null, day_id: 'd1', place_id, position: 0, kind: 'sight' })
  const seed = async () => {
    await db.clearAll()
    await db.places.bulkPut([
      { id: 'p1', version: 1, name: 'Sintra' },
      { id: 'p2', version: 1, name: 'Cabo da Roca' },
      { id: 'p3', version: 1, name: 'Obidos Castle' },
    ] as never[])
    await db.stops.bulkPut([localStop('s1', 'p1'), localStop('s2', 'p2'), localStop('s3', 'p3')] as never[])
  }
  const withKept = (...ids: string[]) => {
    const r = reflowRun()
    const base = r.proposal!.days[0].stops[0]
    r.proposal!.days[0].stops = ids.map((id) => ({ ...base, name: `Kept ${id}`, kept_stop_id: id })) as never
    return r
  }

  it('lists the stop a reflow drops under Will be removed before Apply', async () => {
    await seed()
    setup({ [RUNS]: () => Response.json([withKept('s1', 's2')]) })
    const heading = await screen.findByText('Will be removed')
    const list = heading.parentElement!
    expect(await within(list).findByText('Obidos Castle')).toBeInTheDocument()
    expect(within(list).queryByText('Sintra')).toBeNull()
    expect(within(list).queryByText('Cabo da Roca')).toBeNull()
  })

  it('shows nothing extra when every stop is kept', async () => {
    await seed()
    setup({ [RUNS]: () => Response.json([withKept('s1', 's2', 's3')]) })
    await screen.findByText('Kept s1')
    await act(async () => {})
    expect(screen.queryByText('Will be removed')).toBeNull()
  })
})
