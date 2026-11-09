import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { syncEngine } from '../../shared/offline/instance'
import { stubApi } from '../assistant/testUtil'
import { FixDay } from './FixDay'
import { run, TRIP } from './testUtil'

afterEach(() => {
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

function setup(handlers: Parameters<typeof stubApi>[0], role: 'owner' | 'editor' | 'viewer' = 'owner') {
  const calls = stubApi({ 'GET /api/ai-settings': ai('valid'), [RUNS]: () => Response.json([]), ...handlers })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <FixDay tripId={TRIP} dayId="d1" role={role} />
    </QueryClientProvider>,
  )
  return calls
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
