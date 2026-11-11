import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
    setup({ [RUNS]: () => Response.json([reflowRun({ proposal: { ...reflowRun().proposal, day_id: 'other' } })]) })
    expect(await screen.findByRole('button', { name: 'Fix this day' })).toBeInTheDocument()
    expect(screen.queryByText('Earlier, before the crowds')).toBeNull()
  })

  it('shows why a start failed', async () => {
    setup({ [POST_RUNS]: () => Response.json({ code: 'AI_DAILY_LIMIT', message: 'limit' }, { status: 429 }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Fix this day' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Daily AI limit reached.')
  })

  it('keeps showing a failed fix after a remount, and only for its day', async () => {
    const failing = reflowRun({ id: 'rf9', status: 'failed', proposal: null, error: 'The AI timed out.' })
    let started = false
    setup({
      [POST_RUNS]: () => ((started = true), Response.json(reflowRun({ id: 'rf9', status: 'running', proposal: null }), { status: 201 })),
      [RUNS]: () => Response.json(started ? [failing] : []),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Fix this day' }))
    expect(await screen.findByText('The AI timed out.')).toBeInTheDocument()

    // Remount (fresh component state, e.g. after a reload) on the same day: still there.
    cleanup()
    setup({ [RUNS]: () => Response.json([failing]) })
    expect(await screen.findByText('The AI timed out.')).toBeInTheDocument()

    // Another day does not show it.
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

  it('dismisses a failed fix for good', async () => {
    const failing = reflowRun({ id: 'rf9', status: 'failed', proposal: null, error: 'The AI timed out.' })
    let started = false
    setup({
      [POST_RUNS]: () => ((started = true), Response.json(reflowRun({ id: 'rf9', status: 'running', proposal: null }), { status: 201 })),
      [RUNS]: () => Response.json(started ? [failing] : []),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Fix this day' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('The AI timed out.')).toBeNull()
    cleanup()
    setup({ [RUNS]: () => Response.json([failing]) })
    expect(await screen.findByRole('button', { name: 'Fix this day' })).toBeInTheDocument()
    expect(screen.queryByText('The AI timed out.')).toBeNull()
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
