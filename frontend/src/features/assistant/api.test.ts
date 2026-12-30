import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendMessage } from './api'
import { onUnauthorized } from '../../shared/api/unauthorized'

afterEach(() => {
  vi.unstubAllGlobals()
})

async function drain(sessionId: string) {
  const out = []
  for await (const event of sendMessage(sessionId, 'hi', undefined, new AbortController().signal)) out.push(event)
  return out
}

describe('sendMessage (chat stream)', () => {
  it('reports a 401 with the chat-sessions path to the unauthorized handler', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 'unauthorized', message: 'Sign in' }, { status: 401 })),
    )
    const handler = vi.fn()
    const unregister = onUnauthorized(handler)
    try {
      await expect(drain('s1')).rejects.toMatchObject({ name: 'ApiError', status: 401, code: 'unauthorized' })
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith('/chat-sessions')
    } finally {
      unregister()
    }
  })

  it('does not report a non-401 failure such as a busy limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 'AI_DAILY_LIMIT', message: 'Limit' }, { status: 429 })),
    )
    const handler = vi.fn()
    const unregister = onUnauthorized(handler)
    try {
      await expect(drain('s1')).rejects.toMatchObject({ status: 429, code: 'AI_DAILY_LIMIT' })
      expect(handler).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })

  it('passes the stay and stop ids of a live proposal on', async () => {
    const data = {
      message_id: 'm1',
      summary: 'Shorter',
      status: 'pending',
      ops: [
        { label: 'Change Lisbon', op: 'set_stay_nights', stay_id: 'stay-1' },
        { label: 'Move Belem', op: 'move_stop', stop_id: 'st1' },
      ],
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(`event: proposal\ndata: ${JSON.stringify(data)}\n\n`)))
    await expect(drain('s1')).resolves.toEqual([{ type: 'proposal', ...data }])
  })
})
