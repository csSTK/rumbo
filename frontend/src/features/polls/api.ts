import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'

export interface PollOption {
  id: string
  place: { id: string; name: string; longitude: number; latitude: number; country_code: string }
  votes: number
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

/** Polls every few seconds only while the day has an open poll. */
export const pollsQuery = (tripId: string, dayId?: string) =>
  queryOptions({
    queryKey: pollsKey(tripId),
    queryFn: () => apiFetch<Poll[]>(`/trips/${tripId}/polls`),
    refetchInterval: (query) =>
      query.state.data?.some((p) => p.status === 'open' && (dayId === undefined || p.day_id === dayId))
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

/** Options with the most votes (all of them on a tie or with no votes). */
export function leaders(poll: Poll): PollOption[] {
  const top = Math.max(0, ...poll.options.map((o) => o.votes))
  return poll.options.filter((o) => o.votes === top)
}
