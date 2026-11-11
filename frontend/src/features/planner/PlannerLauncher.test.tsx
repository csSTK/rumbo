import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { stubApi } from '../assistant/testUtil'
import { PlannerLauncher } from './PlannerLauncher'
import { run, TRIP } from './testUtil'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const settings = (status: string, active: string | null = 'anthropic') => () =>
  Response.json({ active_provider: active, providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }] })
const RUNS = `GET /api/trips/${TRIP}/planner-runs`
const POST_RUNS = `POST /api/trips/${TRIP}/planner-runs`

function setup(
  handlers: Parameters<typeof stubApi>[0],
  opts: { role?: 'owner' | 'editor' | 'viewer'; preview?: (m: unknown) => void } = {},
) {
  const calls = stubApi({ 'GET /api/ai-settings': settings('valid'), ...handlers })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <PlannerLauncher tripId={TRIP} role={opts.role ?? 'owner'} onOpenChange={() => {}} onPreview={opts.preview ?? (() => {})} />
    </QueryClientProvider>,
  )
  return calls
}

const open = async () => userEvent.click(await screen.findByRole('button', { name: 'Draft an itinerary' }))

describe('PlannerLauncher', () => {
  it('shows the draft button to an editor with a valid AI key and opens the prompt sheet', async () => {
    setup({ [RUNS]: () => Response.json([]) })
    await open()
    expect(screen.getByRole('region', { name: 'AI draft' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'What should the trip look like?' })).toBeInTheDocument()
  })

  it('returns focus to the draft button when the sheet closes by button or Escape', async () => {
    setup({ [RUNS]: () => Response.json([]) })
    await open()
    await userEvent.click(screen.getByRole('button', { name: 'Close draft' }))
    expect(screen.getByRole('button', { name: 'Draft an itinerary' })).toHaveFocus()
    await open()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: 'AI draft' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Draft an itinerary' })).toHaveFocus()
  })

  it.each([
    ['no active provider', settings('not_set', null)],
    ['an invalid key', settings('invalid')],
  ])('hides the button with %s', async (_n, ai) => {
    setup({ 'GET /api/ai-settings': ai, [RUNS]: () => Response.json([]) })
    await act(async () => {})
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('button', { name: 'Draft an itinerary' })).toBeNull()
  })

  it('shows existing runs read-only to a viewer, without prompt, apply or discard', async () => {
    setup({ [RUNS]: () => Response.json([run()]), 'GET /api/ai-settings': settings('not_set', null) }, { role: 'viewer' })
    await open()
    expect(await screen.findByText('Lisbon to Sintra')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /apply/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /discard/i })).toBeNull()
  })

  it('hides the button from a viewer when there are no runs', async () => {
    setup({ [RUNS]: () => Response.json([]) }, { role: 'viewer' })
    await act(async () => {})
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('button', { name: 'Draft an itinerary' })).toBeNull()
  })

  it('starts a draft with the prompt and shows accessible progress, then polls until proposed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let phase: 'none' | 'running' | 'proposed' = 'none'
    const calls = setup({
      [RUNS]: () => Response.json(phase === 'none' ? [] : [run(phase === 'running' ? { status: 'running', proposal: null } : {})]),
      [POST_RUNS]: () => {
        phase = 'running'
        return Response.json(run({ status: 'running', proposal: null }), { status: 201 })
      },
    })
    await open()
    await userEvent.type(screen.getByRole('textbox', { name: 'What should the trip look like?' }), '3 days Portugal')
    await userEvent.click(screen.getByRole('button', { name: 'Draft trip' }))
    const post = calls.find((c) => c.key === POST_RUNS)!
    expect(JSON.parse(post.init!.body as string)).toEqual({ kind: 'draft', prompt: '3 days Portugal' })
    expect(await screen.findByRole('status', { name: /drafting/i })).toBeInTheDocument()
    phase = 'proposed'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(await screen.findByText('Lisbon to Sintra')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: /drafting/i })).toBeNull()
  })

  it.each([
    [403, 'AI_KEY_REQUIRED', 'Add your API key in settings.'],
    [429, 'AI_DAILY_LIMIT', 'Daily AI limit reached.'],
    [409, 'conflict', 'Two drafts are already running for this trip. Wait for one to finish.'],
  ])('shows the %s error from starting a draft', async (status, code, message) => {
    setup({
      [RUNS]: () => Response.json([]),
      [POST_RUNS]: () => Response.json({ code, message: code === 'conflict' ? message : 'server text' }, { status }),
    })
    await open()
    await userEvent.type(screen.getByRole('textbox', { name: 'What should the trip look like?' }), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Draft trip' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
  })

  it('does not pulse the draft button for a running reflow run', async () => {
    const calls = setup({ [RUNS]: () => Response.json([run({ kind: 'reflow', status: 'running', proposal: null })]) })
    const button = await screen.findByRole('button', { name: 'Draft an itinerary' })
    await waitFor(() => expect(calls.some((c) => c.key === RUNS)).toBe(true))
    await act(async () => {})
    await new Promise((r) => setTimeout(r, 20))
    expect(button).not.toHaveAttribute('data-state')
  })

  it('shows a failed run with its error', async () => {
    setup({ [RUNS]: () => Response.json([run({ status: 'failed', proposal: null, error: 'The model returned invalid output' })]) })
    await open()
    expect(await screen.findByText('The model returned invalid output')).toBeInTheDocument()
  })

  it('previews unapplied proposed stops that carry coordinates on the map while the sheet is open', async () => {
    await db.clearAll() // no places on this device: the proposal carries the coordinates
    const preview = vi.fn()
    setup({ [RUNS]: () => Response.json([run({ applied_days: [1] })]) }, { preview })
    await open()
    await waitFor(() =>
      expect(preview.mock.calls.at(-1)![0]).toEqual([
        expect.objectContaining({ name: 'Proposed: Lisbon', lngLat: [-9.14, 38.72], proposed: true, destination: false }),
        expect.objectContaining({ name: 'Proposed: Sintra', lngLat: [-9.38, 38.8], proposed: true, destination: true }),
      ]),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Close draft' }))
    expect(preview.mock.calls.at(-1)![0]).toEqual([])
  })

  it('falls back to a place in the local store when the stop has no coordinates', async () => {
    await db.clearAll()
    await db.places.put({ id: 'pl-old', version: 1, name: 'Old', longitude: 1, latitude: 2 })
    const preview = vi.fn()
    const old = run()
    old.proposal!.days = [{ title: null, notes: null, stops: [{ name: 'Old', place_id: 'pl-old', unresolved: false, longitude: null, latitude: null, kind: 'sight', duration_minutes: null, reason: '' }] }]
    setup({ [RUNS]: () => Response.json([old]) }, { preview })
    await open()
    await waitFor(() => expect(preview.mock.calls.at(-1)![0]).toEqual([expect.objectContaining({ lngLat: [1, 2] })]))
  })

  it('announces when a running draft becomes ready or fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let current = run({ status: 'running', proposal: null })
    setup({ [RUNS]: () => Response.json([current]) })
    await open()
    const live = screen.getByTestId('planner-live')
    expect(live).toHaveAttribute('aria-live', 'polite')
    expect(live).toHaveTextContent('')
    current = run()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    await waitFor(() => expect(live).toHaveTextContent('Draft ready'))
  })

  it('announces a failed draft with its error as an alert', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let current = run({ status: 'running', proposal: null })
    setup({ [RUNS]: () => Response.json([current]) })
    await open()
    current = run({ status: 'failed', proposal: null, error: 'Model returned junk' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    await waitFor(() => expect(screen.getByTestId('planner-live')).toHaveTextContent('Draft failed: Model returned junk'))
    expect(screen.getAllByRole('alert').some((a) => a.textContent === 'Model returned junk')).toBe(true)
  })

  it('does not close the sheet when Escape is pressed in the prompt', async () => {
    setup({ [RUNS]: () => Response.json([]) })
    await open()
    const box = screen.getByRole('textbox', { name: 'What should the trip look like?' })
    await userEvent.type(box, 'keep me{Escape}')
    expect(screen.getByRole('region', { name: 'AI draft' })).toBeInTheDocument()
    expect(box).toHaveValue('keep me')
  })

  describe('proposal', () => {
    it('keeps Draft trip enabled while a proposal is shown', async () => {
      setup({ [RUNS]: () => Response.json([run()]) })
      await open()
      expect(await screen.findByRole('button', { name: 'Apply day 1' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Draft trip' })).toBeEnabled()
    })

    it('keeps Draft trip enabled after the proposal is discarded', async () => {
      const calls = setup({
        [RUNS]: () => Response.json([run()]),
        'POST /api/trips/t1/planner-runs/r1/discard': () => Response.json(run({ status: 'discarded', proposal: null })),
      })
      await open()
      await userEvent.click(await screen.findByRole('button', { name: 'Discard draft' }))
      await waitFor(() => expect(screen.queryByText('Sintra to Porto')).toBeNull())
      expect(calls.some((c) => c.key === 'POST /api/trips/t1/planner-runs/r1/discard')).toBe(true)
      expect(screen.getByRole('button', { name: 'Draft trip' })).toBeEnabled()
    })

    it('an empty prompt is not sent; the prompt gets focus and asks for a description', async () => {
      const calls = setup({ [RUNS]: () => Response.json([run()]) })
      await open()
      await userEvent.click(screen.getByRole('button', { name: 'Draft trip' }))
      const box = screen.getByRole('textbox', { name: 'What should the trip look like?' })
      expect(box).toHaveFocus()
      expect(box).toHaveAttribute('aria-invalid', 'true')
      expect(box).toHaveAccessibleDescription('Describe the trip first.')
      expect(calls.some((c) => c.key === POST_RUNS)).toBe(false)
    })

    it('lists days and stops with issues inline and assumptions', async () => {
      setup({ [RUNS]: () => Response.json([run()]) })
      await open()
      const day1 = (await screen.findByText('Lisbon to Sintra')).closest('section')!
      expect(within(day1).getByText('Sintra')).toBeInTheDocument()
      expect(within(day1).getByText('Palaces')).toBeInTheDocument()
      expect(within(day1).getByText('Sintra may be closed')).toBeInTheDocument()
      const day2 = screen.getByText('Sintra to Porto').closest('section')!
      expect(within(day2).getByText('Day 2 drives 6 h')).toBeInTheDocument()
      expect(within(day2).getByText('Secret beach')).toBeInTheDocument()
      expect(within(day2).getByText('Not found on the map')).toBeInTheDocument()
      expect(screen.getByText('Trip is tight on budget')).toBeInTheDocument()
      expect(screen.getByText('Assumed campsites over wild camping')).toBeInTheDocument()
    })

    it('applies a single day, then pulls the itinerary', async () => {
      const sync = vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
      let applied: number[] = []
      const calls = setup({
        [RUNS]: () => Response.json([run({ applied_days: applied })]),
        [`POST /api/trips/${TRIP}/planner-runs/r1/apply`]: () => {
          applied = [0]
          return Response.json(run({ applied_days: [0] }))
        },
      })
      await open()
      const day1 = (await screen.findByText('Lisbon to Sintra')).closest('section')!
      await userEvent.click(within(day1).getByRole('button', { name: 'Apply day 1' }))
      const post = calls.find((c) => c.key.endsWith('/apply'))!
      expect(JSON.parse(post.init!.body as string)).toEqual({ days: [0] })
      await waitFor(() => expect(sync).toHaveBeenCalled())
      expect(await within(day1).findByText('Applied')).toBeInTheDocument()
      expect(within(day1).queryByRole('button', { name: 'Apply day 1' })).toBeNull()
    })

    it('applies all days when none has unresolved stops', async () => {
      vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
      const resolved = run()
      resolved.proposal!.days[1].stops = [{ name: 'Porto', place_id: 'pl-porto', unresolved: false, kind: 'sight', duration_minutes: null, reason: '' }]
      const calls = setup({
        [RUNS]: () => Response.json([resolved]),
        [`POST /api/trips/${TRIP}/planner-runs/r1/apply`]: () => Response.json({ ...resolved, status: 'applied', applied_days: [0, 1] }),
      })
      await open()
      await userEvent.click(await screen.findByRole('button', { name: 'Apply all' }))
      const post = calls.find((c) => c.key.endsWith('/apply'))!
      expect(JSON.parse(post.init!.body as string)).toEqual({})
    })

    it('blocks applying a day with an unresolved stop, and apply all', async () => {
      setup({ [RUNS]: () => Response.json([run()]) })
      await open()
      expect(await screen.findByRole('button', { name: 'Apply day 2' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Apply all' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Apply day 1' })).toBeEnabled()
    })

    it('shows the server message when apply fails with 409', async () => {
      vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
      setup({
        [RUNS]: () => Response.json([run()]),
        [`POST /api/trips/${TRIP}/planner-runs/r1/apply`]: () =>
          Response.json({ code: 'conflict', message: 'This draft was already applied.' }, { status: 409 }),
      })
      await open()
      await userEvent.click(await screen.findByRole('button', { name: 'Apply day 1' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('This draft was already applied.')
    })

    it('discards a draft', async () => {
      let discarded = false
      const calls = setup({
        [RUNS]: () => Response.json([discarded ? run({ status: 'discarded' }) : run()]),
        [`POST /api/trips/${TRIP}/planner-runs/r1/discard`]: () => {
          discarded = true
          return Response.json(run({ status: 'discarded' }))
        },
      })
      await open()
      await userEvent.click(await screen.findByRole('button', { name: 'Discard draft' }))
      await waitFor(() => expect(calls.some((c) => c.key.endsWith('/discard'))).toBe(true))
      await waitFor(() => expect(screen.queryByText('Lisbon to Sintra')).toBeNull())
    })
  })
})
