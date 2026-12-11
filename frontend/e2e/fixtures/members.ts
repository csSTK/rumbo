import type { ApiMock } from './api'

interface MembersPageMocks {
  /** The signed-in member's role; only owners load the invite links. */
  role?: 'owner' | 'editor' | 'viewer'
  /** Their 'Count in Where I've been' setting. */
  countInVisited?: boolean
  /** The trip's invite links (owners only). */
  inviteLinks?: unknown[]
}

/**
 * Mocks what the Members page loads besides the member and invitation lists: the member's own
 * settings (`GET /members/me`) and, for owners, the invite links. Defaults: owner, counted, no
 * links. Register more specific mocks for the same paths after this call to override them.
 */
export function mockMembersPage(api: ApiMock, tripId: string, options: MembersPageMocks = {}): void {
  const { role = 'owner', countInVisited = true, inviteLinks = [] } = options
  api.mock('GET', `/api/trips/${tripId}/members/me`, { body: { role, count_in_visited: countInVisited } })
  if (role === 'owner') api.mock('GET', `/api/trips/${tripId}/invite-links`, { body: inviteLinks })
}
