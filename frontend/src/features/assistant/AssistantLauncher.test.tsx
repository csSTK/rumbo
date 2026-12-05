import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantLauncher } from './AssistantLauncher'
import { stubApi } from './testUtil'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const provider = (status: string) => ({ provider: 'anthropic', status, hint: null, base_url: null, model: null })
const settings = (active: string | null, status: string) => () =>
  Response.json({ active_provider: active, providers: [provider(status)] })

const proposal = { summary: 'Add Sintra', ops: [{ op: 'add_stop', label: 'Add Sintra' }] }
const session = { id: 's1', trip_id: 't1', title: null, created_at: 'x', last_message_at: 'x' }

function setup(ai: () => Response, role: 'owner' | 'editor' | 'viewer' = 'owner', stopId: string | null = null) {
  const calls = stubApi({
    'GET /api/ai-settings': ai,
    'GET /api/trips/t1/chat-sessions': () => Response.json([session]),
    'GET /api/chat-sessions/s1/messages': () =>
      Response.json([
        { id: 'a1', role: 'assistant', content: [], proposal, proposal_status: 'pending', created_at: 'x' },
      ]),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <AssistantLauncher tripId="t1" role={role} selectedDayId={stopId ? 'd1' : null} selectedStopId={stopId} />
    </QueryClientProvider>,
  )
  return calls
}

describe('AssistantLauncher', () => {
  it('shows the sparkle button with a valid active AI config and opens the sheet', async () => {
    setup(settings('anthropic', 'valid'))
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    expect(screen.getByRole('region', { name: 'Assistant' })).toBeInTheDocument()
  })

  it.each([
    ['no active provider', settings(null, 'not_set')],
    ['an invalid key', settings('anthropic', 'invalid')],
  ])('hides the button with %s', async (_n, ai) => {
    setup(ai)
    await act(async () => {})
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('button', { name: 'Ask the assistant' })).not.toBeInTheDocument()
  })

  it('hides the button while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    setup(settings('anthropic', 'valid'))
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('button', { name: 'Ask the assistant' })).not.toBeInTheDocument()
  })

  it('viewers get the proposal read-only', async () => {
    setup(settings('anthropic', 'valid'), 'viewer')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    expect(await screen.findByRole('group', { name: 'Proposed changes' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
  })

  it('owners can confirm', async () => {
    setup(settings('anthropic', 'valid'))
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    expect(await screen.findByRole('button', { name: 'Confirm' })).toBeInTheDocument()
  })

  it('returns focus to the sparkle button when the sheet closes', async () => {
    setup(settings('anthropic', 'valid'))
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Close assistant' }))
    expect(screen.getByRole('button', { name: 'Ask the assistant' })).toHaveFocus()
  })

  it('sends the open stop with the day as the chat view', async () => {
    document.cookie = 'rumbo_csrf=tok'
    const calls = setup(settings('anthropic', 'valid'), 'owner', 's1')
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    const post = await vi.waitFor(() => calls.find((c) => c.key === 'POST /api/chat-sessions/s1/messages')!)
    expect(JSON.parse(post.init!.body as string).view).toEqual({ day_id: 'd1', stop_id: 's1' })
  })

  it('closes the open sheet and reports onOpenChange(false) when the AI config turns invalid', async () => {
    let status = 'valid'
    stubApi({
      'GET /api/ai-settings': () => Response.json({ active_provider: 'anthropic', providers: [provider(status)] }),
      'GET /api/trips/t1/chat-sessions': () => Response.json([session]),
      'GET /api/chat-sessions/s1/messages': () => Response.json([]),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onOpenChange = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <AssistantLauncher tripId="t1" role="owner" selectedDayId={null} onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    status = 'invalid'
    await act(async () => {
      await client.invalidateQueries()
    })
    expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })
})
