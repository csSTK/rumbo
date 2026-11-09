import type { Poll } from './api'

export const TRIP = 't1'

export function poll(over: Partial<Poll> = {}): Poll {
  return {
    id: 'poll1',
    trip_id: TRIP,
    day_id: 'd1',
    question: 'Where do we sleep?',
    status: 'open',
    created_by_user_id: 'u1',
    created_at: '2026-11-10T10:00:00Z',
    options: [
      { id: 'o1', place: { id: 'pl1', name: 'Camping Alfa', longitude: -9.1, latitude: 38.7, country_code: 'PT' }, votes: 2 },
      { id: 'o2', place: { id: 'pl2', name: 'Camping Beta', longitude: -9.2, latitude: 38.8, country_code: 'PT' }, votes: 1 },
    ],
    total_votes: 3,
    my_vote_option_id: null,
    ...over,
  }
}
