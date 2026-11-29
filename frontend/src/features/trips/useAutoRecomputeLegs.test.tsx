import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syncEngine } from '../../shared/offline/instance'
import { useAutoRecomputeLegs } from './useAutoRecomputeLegs'
import { noteRecompute, useRoutingUnavailable } from './routingStatus'

const URL = '/api/trips/t1/legs/recompute'

/** Fake server: `remaining` uncomputed pairs, each recompute routes up to 10; `answer` can override. */
function setup(initial: number, answer?: (call: number) => Response | undefined) {
  const state = { remaining: initial, calls: 0, synced: initial }
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url !== URL) return Promise.resolve(Response.json({ code: 'nf', message: url }, { status: 404 }))
      state.calls += 1
      const custom = answer?.(state.calls)
      if (custom) return Promise.resolve(custom)
      state.remaining = Math.max(0, state.remaining - 10)
      return Promise.resolve(Response.json([]))
    }),
  )
  // The pull after the recompute brings the routed legs into the local store.
  vi.spyOn(syncEngine, 'syncNow').mockImplementation(async () => {
    state.synced = state.remaining
    return 'ok'
  })
  return state
}

const client = new QueryClient()

function run(state: { synced: number }, enabled = true) {
  return renderHook(
    ({ n, on }) => useAutoRecomputeLegs('t1', n, on),
    {
      initialProps: { n: state.synced, on: enabled },
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    },
  )
}

async function settle(view: ReturnType<typeof run>, state: { synced: number }, on = true) {
  await act(async () => {
    view.rerender({ n: state.synced, on })
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe('useAutoRecomputeLegs', () => {
  beforeEach(() => vi.restoreAllMocks())
  afterEach(() => vi.unstubAllGlobals())

  it('keeps recomputing while uncomputed pairs remain until all are filled', async () => {
    const state = setup(25)
    const view = run(state)
    for (let i = 0; i < 6; i++) await settle(view, state)
    expect(state.calls).toBe(3)
    expect(state.remaining).toBe(0)
  })

  it('refetches the warnings after a recompute so drive-time warnings are not stale', async () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const state = setup(5)
    const view = run(state)
    for (let i = 0; i < 3; i++) await settle(view, state)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['trips', 't1', 'feasibility'] })
  })

  it('does nothing when every leg is computed', async () => {
    const state = setup(0)
    const view = run(state)
    await settle(view, state)
    expect(state.calls).toBe(0)
  })

  it('does nothing while disabled (viewer, offline)', async () => {
    const state = setup(15)
    const view = run(state, false)
    await settle(view, state, false)
    expect(state.calls).toBe(0)
  })

  it('stops after a 429 instead of hammering the rate limit', async () => {
    const state = setup(40, (call) =>
      call === 2 ? Response.json({ code: 'rate_limited', message: 'slow' }, { status: 429, headers: { 'Retry-After': '30' } }) : undefined,
    )
    const view = run(state)
    for (let i = 0; i < 6; i++) await settle(view, state)
    expect(state.calls).toBe(2)
    expect(state.remaining).toBe(30)
  })

  it('stops when a call makes no progress', async () => {
    const state = setup(5, () => Response.json([]))
    state.remaining = 5
    const view = run(state)
    for (let i = 0; i < 6; i++) await settle(view, state)
    expect(state.calls).toBe(1)
  })

  it('starts again when the pair count changes after it stopped', async () => {
    const state = setup(5, () => Response.json([]))
    const view = run(state)
    for (let i = 0; i < 3; i++) await settle(view, state)
    expect(state.calls).toBe(1)
    state.synced = 7
    await settle(view, state)
    await waitFor(() => expect(state.calls).toBe(2))
  })
})

describe('useAutoRecomputeLegs routing failure', () => {
  beforeEach(() => vi.restoreAllMocks())
  afterEach(() => {
    vi.unstubAllGlobals()
    noteRecompute('t1')
  })

  it('marks the trip as routing-unavailable on a provider failure and clears it after a success', async () => {
    const state = setup(5, (call) =>
      call === 1 ? Response.json({ code: 'routing_unavailable', message: 'x' }, { status: 502 }) : undefined,
    )
    const view = run(state)
    await settle(view, state)
    const flag = renderHook(() => useRoutingUnavailable('t1'))
    expect(flag.result.current).toBe(true)
    act(() => noteRecompute('t1'))
    expect(flag.result.current).toBe(false)
  })

  it('does not mark the trip on a rate limit', async () => {
    const state = setup(5, () => Response.json({ code: 'rate_limited', message: 'x' }, { status: 429 }))
    const view = run(state)
    await settle(view, state)
    expect(renderHook(() => useRoutingUnavailable('t1')).result.current).toBe(false)
  })
})
