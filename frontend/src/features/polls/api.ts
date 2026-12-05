import { queryOptions } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'

export interface PollOption {
  id: string
  place: { id: string; name: string; longitude: number; latitude: number; country_code: string }
  votes: number
  /** The place left the trip: the count stays, voting is refused. */
  unavailable?: boolean
}

export interface Poll {
  id: string
  trip_id: string
  day_id: string | null
  question: string
  status: 'open' | 'closed'
  created_by_user_id: string | null
  created_at: string
  options: PollOption[]
  total_votes: number
  my_vote_option_id: string | null
}

export const MAX_OPTIONS = 10

/** Counts change while others vote: refetch every few seconds (and on focus) while the day sheet is open. */
const REFRESH_MS = 8000

export const pollsKey = (tripId: string) => ['polls', tripId] as const

const metaKey = (tripId: string) => `polls:${tripId}`

/**
 * Polls every few seconds only while the day has an open poll (and the device is online). Every
 * successful fetch is kept in the Dexie `meta` table; when the request fails without a server answer (offline) the last
 * stored copy answers, so a reload offline still shows the polls read-only.
 */
export const pollsQuery = (tripId: string, dayId?: string) =>
  queryOptions({
    queryKey: pollsKey(tripId),
    queryFn: async (): Promise<Poll[]> => {
      try {
        const polls = await apiFetch<Poll[]>(`/trips/${tripId}/polls`)
        try {
          await db.setMeta(metaKey(tripId), polls)
        } catch {
          // storage unavailable (quota, private mode): the fresh answer still counts
        }
        return polls
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 401 || error.status === 403 || error.status === 404)
            await db.meta.delete(metaKey(tripId)).catch(() => undefined)
          throw error
        }
        const stored = await db.getMeta<Poll[]>(metaKey(tripId)).catch(() => undefined)
        if (stored) return stored
        throw error
      }
    },
    networkMode: 'always',
    refetchInterval: (query) =>
      navigator.onLine && query.state.data?.some((p) => p.status === 'open' && (dayId === undefined || p.day_id === dayId))
        ? REFRESH_MS
        : false,
  })

export const createPoll = (tripId: string, body: { question: string; day_id: string; place_ids: string[] }) =>
  apiFetch<Poll>(`/trips/${tripId}/polls`, { method: 'POST', body: JSON.stringify(body) })

export const castVote = (tripId: string, pollId: string, optionId: string) =>
  apiFetch<Poll>(`/trips/${tripId}/polls/${pollId}/vote`, {
    method: 'POST',
    body: JSON.stringify({ option_id: optionId }),
  })

export const withdrawVote = (tripId: string, pollId: string) =>
  apiFetch<Poll>(`/trips/${tripId}/polls/${pollId}/vote`, { method: 'DELETE' })

export const deletePoll = (tripId: string, pollId: string) =>
  apiFetch<void>(`/trips/${tripId}/polls/${pollId}`, { method: 'DELETE' })

export const closePoll = (
  tripId: string,
  pollId: string,
  body: { add_winner_to_day: boolean; day_id?: string; option_id?: string },
) => apiFetch<Poll>(`/trips/${tripId}/polls/${pollId}/close`, { method: 'POST', body: JSON.stringify(body) })

/** Available options with the most votes (all of them on a tie or with no votes); a deleted place never leads. */
export function leaders(poll: Poll): PollOption[] {
  const live = poll.options.filter((o) => !o.unavailable)
  const top = Math.max(0, ...live.map((o) => o.votes))
  return live.filter((o) => o.votes === top)
}
