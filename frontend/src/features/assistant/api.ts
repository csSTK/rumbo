import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { reportUnauthorized } from '../../shared/api/unauthorized'
import { readSse } from './sse'

export interface ChatSession {
  id: string
  trip_id: string
  title: string | null
  created_at: string
  last_message_at: string
}

export interface ProposalOp {
  op: string
  label: string
}

export type ProposalStatus = 'pending' | 'confirmed' | 'rejected'

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'tool'
  content: { type: string; text?: string }[]
  proposal: { summary: string; ops: ProposalOp[] } | null
  proposal_status: ProposalStatus | null
  created_at: string
}

export interface ViewContext {
  day_id?: string
  stop_id?: string
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; id: string; name: string; status: 'running' | 'done' | 'error' }
  | { type: 'proposal'; message_id: string; summary: string; ops: ProposalOp[]; status: ProposalStatus }
  | { type: 'done'; message_id: string; limit_reached: boolean }
  | { type: 'error'; code: string; message: string }

export const listSessions = (tripId: string) =>
  apiFetch<ChatSession[]>(`/trips/${tripId}/chat-sessions`)

export const createSession = (tripId: string) =>
  apiFetch<ChatSession>(`/trips/${tripId}/chat-sessions`, { method: 'POST', body: JSON.stringify({}) })

export const listMessages = (sessionId: string) =>
  apiFetch<ChatMessage[]>(`/chat-sessions/${sessionId}/messages`)

export const confirmProposal = (messageId: string) =>
  apiFetch<{ message: ChatMessage; applied: number }>(`/chat-messages/${messageId}/confirm`, {
    method: 'POST',
  })

export const rejectProposal = (messageId: string) =>
  apiFetch<ChatMessage>(`/chat-messages/${messageId}/reject`, { method: 'POST' })

function csrfToken(): string | null {
  const part = document.cookie.split('; ').find((c) => c.startsWith('rumbo_csrf='))
  return part ? decodeURIComponent(part.slice('rumbo_csrf='.length)) : null
}

function asEvent(event: string, data: unknown): StreamEvent | null {
  if (typeof data !== 'object' || data === null) return null
  const d = data as Record<string, unknown>
  switch (event) {
    case 'text':
      return typeof d.delta === 'string' ? { type: 'text', delta: d.delta } : null
    case 'tool':
      return typeof d.id === 'string' ? ({ type: 'tool', ...d } as StreamEvent) : null
    case 'proposal':
      return typeof d.message_id === 'string' ? ({ type: 'proposal', ...d } as StreamEvent) : null
    case 'done':
      return typeof d.message_id === 'string'
        ? { type: 'done', message_id: d.message_id, limit_reached: d.limit_reached === true }
        : null
    case 'error':
      return typeof d.code === 'string'
        ? { type: 'error', code: d.code, message: String(d.message ?? '') }
        : null
    default:
      return null
  }
}

/**
 * Sends a message and yields the reply's events. The endpoint is a POST, so this reads the
 * body stream with fetch (EventSource cannot POST). Aborting `signal` stops the read.
 * Throws ApiError for 4xx before the stream starts (e.g. AI_DAILY_LIMIT, AI_KEY_REQUIRED).
 */
export async function* sendMessage(
  sessionId: string,
  text: string,
  view: ViewContext | undefined,
  signal: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' })
  const csrf = csrfToken()
  if (csrf) headers.set('X-CSRF-Token', csrf)
  const response = await fetch(`/api/chat-sessions/${sessionId}/messages`, {
    method: 'POST',
    credentials: 'include',
    headers,
    signal,
    body: JSON.stringify(view && Object.keys(view).length ? { text, view } : { text }),
  })
  if (!response.ok || !response.body) {
    if (response.status === 401) reportUnauthorized('/chat-sessions')
    const body: unknown = await response.json().catch(() => null)
    const b = body as { code?: unknown; message?: unknown } | null
    throw new ApiError(response.status, {
      code: typeof b?.code === 'string' ? b.code : 'unknown_error',
      message: typeof b?.message === 'string' ? b.message : response.statusText || 'Request failed',
    })
  }
  for await (const { event, data } of readSse(response.body)) {
    const parsed = asEvent(event, data)
    if (parsed) yield parsed
  }
}
