import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantLauncher } from './AssistantLauncher'
import { RumboDb } from '../../shared/offline/db'
import { SyncConflictWarning } from '../../shared/offline/SyncConflictWarning'
import type { SyncEngine } from '../../shared/offline/sync'
import { liveStream, stubApi } from './testUtil'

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
    await userEvent.click(await screen.findByRole('button', { name: 'Back to trip' }))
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
  describe('way back', () => {
    const open = async () => userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))

    it('closes the sheet on browser back and leaves the page where it is', async () => {
      const here = window.location.href
      setup(settings('anthropic', 'valid'))
      await open()
      await screen.findByRole('region', { name: 'Assistant' })
      await act(async () => {
        window.history.back()
        await new Promise((r) => setTimeout(r, 30))
      })
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
      expect(window.location.href).toBe(here)
    })

    it('stays open when something above it pops its own history entry', async () => {
      setup(settings('anthropic', 'valid'))
      await open()
      await screen.findByRole('region', { name: 'Assistant' })
      // Like a sheet opened over the chat: it pushes on top of the chat's entry and takes that back on close.
      window.history.pushState({ ...(window.history.state as object), other: true }, '')
      await act(async () => {
        window.history.back()
        await new Promise((r) => setTimeout(r, 30))
      })
      expect(screen.getByRole('region', { name: 'Assistant' })).toBeInTheDocument()
      await act(async () => {
        window.history.back()
        await new Promise((r) => setTimeout(r, 30))
      })
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    })

    it('names the tab it goes back to with a visible label and returns focus to the sparkle button', async () => {
      setup(settings('anthropic', 'valid'))
      await open()
      expect(await screen.findByText('Trip')).toBeVisible()
      await userEvent.click(screen.getByRole('button', { name: 'Back to trip' }))
      expect(screen.getByRole('button', { name: 'Ask the assistant' })).toHaveFocus()
    })

    it('takes its history entry back when closed with the back control', async () => {
      window.history.replaceState(null, '')
      setup(settings('anthropic', 'valid'))
      await open()
      expect(window.history.state).toMatchObject({ rumboChat: true })
      await userEvent.click(await screen.findByRole('button', { name: 'Back to trip' }))
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
      // The entry is taken back, so a later browser back leaves the page instead of landing on a dead chat entry.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30))
      })
      expect(window.history.state).toBeNull()
      expect(screen.getByRole('button', { name: 'Ask the assistant' })).toBeInTheDocument()
    })

    it('close then immediate reopen leaves exactly one chat entry and one back closes it', async () => {
      window.history.pushState(null, '', '/base') // the pointer is at the tail, so the length is exact
      const before = window.history.length
      setup(settings('anthropic', 'valid'))
      await open()
      const back = await screen.findByRole('button', { name: 'Back to trip' })
      // Same tick: the reopen happens before the pending history.back() of the close has popped.
      act(() => {
        fireEvent.click(back)
      })
      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'Ask the assistant' }))
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60))
      })
      expect(screen.getByRole('region', { name: 'Assistant' })).toBeInTheDocument()
      expect(window.history.length).toBe(before + 1)
      expect(window.history.state).toMatchObject({ rumboChat: true })
      await act(async () => {
        window.history.back()
        await new Promise((r) => setTimeout(r, 60))
      })
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
      expect(window.history.state).toBeNull()
    })

    it('skips a dead chat entry when the page is reached again after navigating away', async () => {
      window.history.replaceState(null, '')
      setup(settings('anthropic', 'valid'))
      await open()
      await screen.findByRole('region', { name: 'Assistant' })
      // Navigate away with the chat open: the page unmounts, the chat entry stays below the new page.
      cleanup()
      window.history.pushState(null, '', '/elsewhere')
      await act(async () => {
        window.history.back()
        await new Promise((r) => setTimeout(r, 30))
      })
      expect(window.history.state).toMatchObject({ rumboChat: true })
      // The trip page mounts again on the dead entry: it steps over it.
      setup(settings('anthropic', 'valid'))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60))
      })
      expect(window.history.state).toBeNull()
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    })

    it('steps over a dead chat list entry and the chat entry below it', async () => {
      window.history.replaceState(null, '')
      window.history.pushState({ rumboChat: true }, '')
      window.history.pushState({ rumboChat: true, rumboChatList: true }, '')
      setup(settings('anthropic', 'valid'))
      await waitFor(() => expect(window.history.state).toBeNull())
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    })

    it('steps over a stale chat entry that sits under a stale kept-text entry', async () => {
      window.history.replaceState(null, '')
      window.history.pushState({ rumboChat: true }, '')
      window.history.pushState({ rumboChat: true, rumboKeptText: true }, '')
      setup(settings('anthropic', 'valid'))
      // The launcher steps over both dead entries, one pop after the other.
      await waitFor(() => expect(window.history.state).toBeNull())
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    })

    describe('with the kept-text sheet mounted too', () => {
      const mountBoth = async () => {
        const back = vi.spyOn(window.history, 'back')
        stubApi({ 'GET /api/ai-settings': settings('anthropic', 'valid'), 'GET /api/trips/t1/chat-sessions': () => Response.json([]) })
        const db = new RumboDb('launcher-stale-stack')
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
          <QueryClientProvider client={client}>
            <AssistantLauncher tripId="t1" role="owner" selectedDayId={null} selectedStopId={null} />
            <SyncConflictWarning db={db} engine={{} as SyncEngine} />
          </QueryClientProvider>,
        )
        // Both steps over dead entries are asynchronous; wait for them to settle, then check nothing went further back.
        await act(async () => {
          await new Promise((r) => setTimeout(r, 300))
        })
        await db.delete()
        return back.mock.calls.length
      }
      const base = () => window.history.pushState({ base: true }, '', '/stale-base')

      it('ends at the base entry on a stale {chat, kept} entry without an extra back', async () => {
        base()
        window.history.pushState({ rumboChat: true, rumboKeptText: true }, '')
        // One dead entry is stepped over by one back, not by one per component.
        expect(await mountBoth()).toBe(1)
        expect(window.history.state).toEqual({ base: true })
      })

      it('ends at the base entry on [base, chat, kept+chat] without an extra back', async () => {
        base()
        window.history.pushState({ rumboChat: true }, '')
        window.history.pushState({ rumboChat: true, rumboKeptText: true }, '')
        // Two dead entries, two steps: a third back would leave the page.
        expect(await mountBoth()).toBe(2)
        expect(window.history.state).toEqual({ base: true })
      })
    })

    it('keeps the trip page when the launcher unmounts with the chat open and returns on the same page', async () => {
      window.history.pushState(null, '', '/before-trip')
      window.history.pushState(null, '', '/trip')
      setup(settings('anthropic', 'valid'))
      await open()
      await screen.findByRole('region', { name: 'Assistant' })
      // The trip vanishes (membership removed, then restored by a sync): the launcher unmounts and remounts in place.
      cleanup()
      setup(settings('anthropic', 'valid'))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60))
      })
      expect(window.location.pathname).toBe('/trip')
      expect(window.history.state).toBeNull()
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
      // One more back leaves the trip, as without the chat.
      await act(async () => {
        window.history.back()
        await new Promise((r) => setTimeout(r, 60))
      })
      expect(window.location.pathname).toBe('/before-trip')
    })

    it('does not cancel a running reply when closed and shows it again on reopen', async () => {
      const live = liveStream()
      let signal: AbortSignal | undefined
      document.cookie = 'rumbo_csrf=tok'
      stubApi({
        'GET /api/ai-settings': settings('anthropic', 'valid'),
        'GET /api/trips/t1/chat-sessions': () => Response.json([session]),
        'GET /api/chat-sessions/s1/messages': () => Response.json([]),
        'POST /api/chat-sessions/s1/messages': (init) => {
          signal = init?.signal ?? undefined
          return live.response
        },
      })
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <AssistantLauncher tripId="t1" role="owner" selectedDayId={null} />
        </QueryClientProvider>,
      )
      await open()
      await userEvent.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi')
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      await vi.waitFor(() => expect(signal).toBeDefined())
      live.push('text', { delta: 'Working on it' })
      await screen.findByText('Working on it')
      await userEvent.click(screen.getByRole('button', { name: 'Back to trip' }))
      expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
      expect(signal?.aborted).toBe(false)
      live.push('text', { delta: ' now' })
      await open()
      expect(await screen.findByText('Working on it now')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument()
    })
  })
})
