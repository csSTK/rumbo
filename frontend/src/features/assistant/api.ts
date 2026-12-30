import { apiErrorFromResponse, apiFetch } from '../../shared/api/apiFetch'
import { readCsrfToken } from '../../shared/api/csrf'
import { readSse } from './sse'

export interface ChatSession {
  id: string
  trip_id: string
  title: string | null
  created_at: string
  last_message_at: string
  /** A reply is being written right now (the turn lease is held). */
  turn_running?: boolean
}

export interface ProposalOp {
  op: string
  /** English fallback for old messages without a code. */
  label: string
  code?: string
  params?: Record<string, string | number | boolean | object>
  /** Set on stay ops (set_stay_nights). */
  stay_id?: string
  /** Set on stop ops (move_stop, remove_stop). */
  stop_id?: string
}

/** A place the assistant named in a reply (from the turn's tool results). */
export interface ChatPlace {
  place_id: string
  name: string
  category: string | null
  lat: number
  lon: number
  opening_hours: string | null
}

export interface TravelPlaceRef {
  name: string
  lat: number | null
  lon: number | null
}

/** One travel search the assistant ran in a turn (`search_travel`), as the server stored it. */
export interface TravelSearch {
  query: {
    kind: 'flight' | 'train' | 'bus' | 'ferry' | 'accommodation'
    from: TravelPlaceRef | null
    to: TravelPlaceRef | null
    place: TravelPlaceRef | null
    depart_date: string | null
    return_date: string | null
    check_in: string | null
    check_out: string | null
    travellers: number | null
  }
  mode: 'web' | 'links'
  reason: 'disabled' | 'unsupported' | null
  error: 'search_failed' | 'search_limit' | null
  /** The booking site the user named; absent on results stored before this field. */
  site?: string | null
  /** False = the provider could not limit the search to `site`; null/absent = no claim. */
  site_filter_applied?: boolean | null
  results: TravelResult[]
}

/** One option found by the provider's web search. Estimates only; titles and providers are untrusted text. */
export interface TravelResult {
  kind: TravelSearch['query']['kind']
  title: string
  provider: string | null
  /** Local wall-clock time, YYYY-MM-DDTHH:MM. */
  depart_at: string | null
  arrive_at: string | null
  check_in: string | null
  check_out: string | null
  price: number | null
  currency: string | null
  /** What the price covers, as the page states it; absent on results stored before this field. */
  price_basis?: 'total' | 'per_night' | 'per_person' | null
  /** One short distinguishing fact (untrusted text). */
  note?: string | null
  price_is_estimate: true
  url: string
}

export type ProposalStatus = 'pending' | 'confirmed' | 'rejected'

/** One sync-push change that reverts part of a confirm (same shape as the outbox entries). */
export interface UndoChange {
  table: string
  id: string
  base_version: number | null
  deleted?: boolean
  data: Record<string, unknown>
}

/** What a confirm applied: the ops, the undo plan (null = not undoable) and the touched days after it. */
export interface ProposalApplied {
  op_indexes: number[]
  undo: UndoChange[] | null
  days: { day_id: string; version: number; lodging_id: string | null; lodging_version?: number | null; stops: { id: string; version: number }[] }[]
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'tool'
  content: { type: string; text?: string }[]
  proposal: {
    summary: string
    /** Set by server-built proposals; the title is then written from the code and params. */
    summary_code?: string | null
    summary_params?: Record<string, string | number | boolean> | null
    ops: ProposalOp[]
    display?: { code: string; params: ProposalOp['params'] }[]
  } | null
  proposal_status: ProposalStatus | null
  /** Set once the proposal was confirmed. */
  proposal_applied?: ProposalApplied | null
  /** Places the reply names (final assistant replies only). */
  places?: ChatPlace[]
  /** Travel searches of the turn (final assistant replies only). */
  travel_results?: TravelSearch[]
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
  | { type: 'done'; message_id: string; limit_reached: boolean; cut_off: boolean; places: ChatPlace[]; travel_results: TravelSearch[] }
  | { type: 'error'; code: string; message: string }

export const listSessions = (tripId: string) =>
  apiFetch<ChatSession[]>(`/trips/${tripId}/chat-sessions`)

export const createSession = (tripId: string) =>
  apiFetch<ChatSession>(`/trips/${tripId}/chat-sessions`, { method: 'POST', body: JSON.stringify({}) })

export const listMessages = (sessionId: string) =>
  apiFetch<ChatMessage[]>(`/chat-sessions/${sessionId}/messages`)

/** Renames a chat (1-200 characters; owner only). */
export const renameSession = (sessionId: string, title: string) =>
  apiFetch<ChatSession>(`/chat-sessions/${sessionId}`, { method: 'PATCH', body: JSON.stringify({ title }) })

/** Deletes the chat session and its messages (owner only). */
export const deleteSession = (sessionId: string) =>
  apiFetch<void>(`/chat-sessions/${sessionId}`, { method: 'DELETE' })

/** Confirms a proposal; `opIndexes` applies only those ops (omitted: all of them). */
export const confirmProposal = (messageId: string, opIndexes?: number[]) =>
  apiFetch<{ message: ChatMessage; applied: number; proposal_applied?: ProposalApplied }>(`/chat-messages/${messageId}/confirm`, {
    method: 'POST',
    ...(opIndexes ? { body: JSON.stringify({ op_indexes: opIndexes }) } : {}),
  })

export interface PreviewWarning {
  code: string
  severity: string
  message: string
  params: Record<string, string | number>
}

export interface PreviewDay {
  day_id: string
  day_number: number
  stops_before: number
  stops_after: number
  minutes_before: number | null
  minutes_after: number | null
  warnings_added: PreviewWarning[]
  warnings_cleared: PreviewWarning[]
  route: { mode: 'drive' | 'walk' | 'transfer' | null; estimated: boolean; geometry: [number, number][] }[]
}

export interface PreviewStop {
  op_index: number | null
  stop_id: string | null
  day_id: string
  name: string | null
  lat: number
  lon: number
}

/** What a pending proposal would change (simulated server-side, nothing saved). */
export interface ProposalPreview {
  mode: 'drive' | 'walk' | null
  op_indexes: number[]
  unsimulated_op_indexes: number[]
  days: PreviewDay[]
  added_stops: PreviewStop[]
  removed_stops: PreviewStop[]
  moved_stops: (PreviewStop & { from_day_id: string; from_position: number; to_position: number })[]
}

export const getProposalPreview = (messageId: string, opIndexes: number[], signal?: AbortSignal) =>
  apiFetch<ProposalPreview>(`/chat-messages/${messageId}/preview?${new URLSearchParams({ ops: opIndexes.join(',') })}`, { signal })

export const rejectProposal = (messageId: string) =>
  apiFetch<ChatMessage>(`/chat-messages/${messageId}/reject`, { method: 'POST' })

/** Asks for an 'Add to day' proposal for places the reply named; nothing is saved until the proposal is confirmed. */
export const addPlaces = (messageId: string, placeIds: string[], dayId: string) =>
  apiFetch<ChatMessage>(`/chat-messages/${messageId}/add-place`, {
    method: 'POST',
    body: JSON.stringify({ place_ids: placeIds, day_id: dayId }),
  })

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
        ? {
            type: 'done',
            message_id: d.message_id,
            limit_reached: d.limit_reached === true,
            cut_off: d.cut_off === true,
            places: Array.isArray(d.places) ? (d.places as ChatPlace[]) : [],
            travel_results: Array.isArray(d.travel_results) ? (d.travel_results as TravelSearch[]) : [],
          }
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
  onAccepted?: () => void, // the server took the message (its question is stored)
): AsyncGenerator<StreamEvent> {
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' })
  const csrf = readCsrfToken()
  if (csrf) headers.set('X-CSRF-Token', csrf)
  const response = await fetch(`/api/chat-sessions/${sessionId}/messages`, {
    method: 'POST',
    credentials: 'include',
    headers,
    signal,
    body: JSON.stringify(view && Object.keys(view).length ? { text, view } : { text }),
  })
  if (!response.ok || !response.body) throw await apiErrorFromResponse(response, '/chat-sessions')
  onAccepted?.()
  for await (const { event, data } of readSse(response.body)) {
    const parsed = asEvent(event, data)
    if (parsed) yield parsed
  }
}
