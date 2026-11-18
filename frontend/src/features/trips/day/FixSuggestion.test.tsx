import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { syncEngine } from '../../../shared/offline/instance'
import { stubApi } from '../../assistant/testUtil'
import type { PlannerRun } from '../../planner/api'
import type { Issue } from '../api'
import { Warnings } from './Warnings'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP = 't1'
const FIX = `POST /api/trips/${TRIP}/feasibility/fix`
const APPLY = `POST /api/trips/${TRIP}/planner-runs/f1/apply`
const DISCARD = `POST /api/trips/${TRIP}/planner-runs/f1/discard`
const issue: Issue = { severity: 'warning', day_id: 'd1', stop_id: null, code: 'drive_time_exceeded', message: 'Day 1 has 7 h of driving.' }
const keys = (status: string) => () =>
  Response.json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }] })

const fixRun = (over: Partial<PlannerRun> = {}): PlannerRun => ({
  id: 'f1', trip_id: TRIP, kind: 'feasibility', day_id: null, status: 'proposed', prompt: issue.message,
  proposal: {
    code: 'drive_time_exceeded', message: issue.message,
    ops: [
      { op: 'move', stop_id: 's2', stop_name: 'Evora <b>x</b>', day_id: 'd2', day_label: 'Day 2', position: 0 },
      { op: 'remove', stop_id: 's3', stop_name: 'Faro', day_id: null, day_label: null, position: null },
    ],
  } as never,
  model: 'm', error: null, error_code: null, applied_days: [], created_at: '', updated_at: '', ...over,
})

function setup(handlers: Parameters<typeof stubApi>[0], props: { role?: 'owner' | 'editor' | 'viewer'; issue?: Issue } = {}) {
  const calls = stubApi({ 'GET /api/ai-settings': keys('valid'), ...handlers })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Warnings issues={[props.issue ?? issue]} tripId={TRIP} role={props.role ?? 'owner'} />
    </QueryClientProvider>,
  )
  return calls
}
const open = () => userEvent.click(screen.getByRole('button', { name: /^Warning:/ }))

describe('FixSuggestion', () => {
  it('proposes a fix, lists the changes as text and writes nothing until applied', async () => {
    const calls = setup({ [FIX]: () => Response.json(fixRun(), { status: 201 }) })
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest a fix' }))
    const body = JSON.parse(calls.find((c) => c.key === FIX)!.init!.body as string)
    expect(body).toEqual({ code: 'drive_time_exceeded', day_id: 'd1', stop_id: null })
    expect(await screen.findByText(/Move Evora <b>x<\/b> to Day 2/)).toBeInTheDocument()
    expect(screen.getByText(/Remove Faro/)).toBeInTheDocument()
    expect(document.querySelector('.fix-suggestion b')).toBeNull()
    expect(calls.some((c) => c.key === APPLY)).toBe(false)
  })

  it('applies after the user confirms, then refreshes the trip', async () => {
    const syncNow = vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
    const calls = setup({
      [FIX]: () => Response.json(fixRun(), { status: 201 }),
      [APPLY]: () => Response.json(fixRun({ status: 'applied' })),
    })
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest a fix' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Apply fix' }))
    expect(await screen.findByText('Fix applied.')).toBeInTheDocument()
    expect(calls.some((c) => c.key === APPLY)).toBe(true)
    await waitFor(() => expect(syncNow).toHaveBeenCalled())
  })

  it('discards without applying', async () => {
    const calls = setup({
      [FIX]: () => Response.json(fixRun(), { status: 201 }),
      [DISCARD]: () => Response.json(fixRun({ status: 'discarded' })),
    })
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest a fix' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(calls.some((c) => c.key === DISCARD)).toBe(true))
    expect(calls.some((c) => c.key === APPLY)).toBe(false)
    expect(await screen.findByRole('button', { name: 'Suggest a fix' })).toBeInTheDocument()
  })

  it('shows the conflict message when the trip changed', async () => {
    setup({
      [FIX]: () => Response.json(fixRun(), { status: 201 }),
      [APPLY]: () => Response.json({ code: 'conflict', message: 'The trip changed since this fix was suggested.' }, { status: 409 }),
    })
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest a fix' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Apply fix' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The trip changed since this fix was suggested.')
  })

  it.each([
    ['a viewer', { role: 'viewer' as const }, 'valid'],
    ['a weather warning', { issue: { ...issue, code: 'weather' as const } }, 'valid'],
    ['no valid key', {}, 'not_set'],
  ])('offers no fix for %s', async (_n, props, status) => {
    setup({ 'GET /api/ai-settings': keys(status) }, props)
    await new Promise((r) => setTimeout(r, 30))
    await open()
    expect(screen.queryByRole('button', { name: 'Suggest a fix' })).toBeNull()
  })

  it('offers no fix while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    setup({})
    await new Promise((r) => setTimeout(r, 30))
    await open()
    expect(screen.queryByRole('button', { name: 'Suggest a fix' })).toBeNull()
  })
})
