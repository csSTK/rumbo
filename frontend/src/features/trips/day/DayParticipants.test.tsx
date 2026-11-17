import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../../shared/offline/db'
import { meQuery } from '../../auth/api'
import { type Member, membersQuery } from '../members/api'
import { DayParticipants } from './DayParticipants'

const TRIP = 't1'
const DAY = 'd1'
const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en' as const, theme: 'system' as const }
const MEMBERS: Member[] = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

async function setup(
  role: 'owner' | 'editor' | 'viewer' = 'owner',
  members: Member[] | null = MEMBERS,
  absent: string[] = [],
  stored: Member[] | null = null,
) {
  await db.clearAll()
  await db.memberships.put({ trip_id: TRIP, role })
  await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: TRIP } as never)
  for (const u of absent) {
    await db.day_absences.put({ id: `a-${u}`, version: 1, deleted_at: null, trip_id: TRIP, day_id: DAY, user_id: u })
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQuery.queryKey, ME)
  if (members) client.setQueryData(membersQuery(TRIP).queryKey, members)
  if (stored) await db.setMeta(`members:${TRIP}`, stored)
  render(
    <QueryClientProvider client={client}>
      <DayParticipants tripId={TRIP} dayId={DAY} role={role} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
})

describe('DayParticipants', () => {
  it('renders from the stored member list when the members query has no data (offline start)', async () => {
    await setup('owner', null, ['u2'], MEMBERS)
    expect(await screen.findByRole('button', { name: 'Bo' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Ada' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('stores the member list when the query succeeds', async () => {
    await setup()
    await waitFor(() => expect(db.getMeta(`members:${TRIP}`)).resolves.toEqual(MEMBERS))
  })

  it('shows every member as joining by default', async () => {
    await setup()
    expect(await screen.findByRole('button', { name: 'Ada' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Bo' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('is hidden when the trip has one member', async () => {
    await setup('owner', [MEMBERS[0]])
    await waitFor(() => expect(db.memberships.count()).resolves.toBe(1))
    expect(screen.queryByRole('group', { name: 'Who joins this day' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ada' })).not.toBeInTheDocument()
  })

  it('marks an absent member as not joining', async () => {
    await setup('owner', MEMBERS, ['u2'])
    expect(await screen.findByRole('button', { name: 'Bo' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Ada' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('toggles my own participation instantly and queues the write', async () => {
    await setup('editor')
    await userEvent.click(await screen.findByRole('button', { name: 'Ada' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ada' })).toHaveAttribute('aria-pressed', 'false'))
    const queued = await db.outbox.toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ table: 'day_absences', data: { trip_id: TRIP, day_id: DAY, user_id: 'u1' } })
    // Back to joining: the unsynced create is forgotten.
    await userEvent.click(screen.getByRole('button', { name: 'Ada' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ada' })).toHaveAttribute('aria-pressed', 'true'))
    expect(await db.outbox.count()).toBe(0)
  })

  it('lets an owner change another member', async () => {
    await setup('owner')
    await userEvent.click(await screen.findByRole('button', { name: 'Bo' }))
    await waitFor(() => expect(db.outbox.toArray()).resolves.toMatchObject([{ data: { user_id: 'u2' } }]))
  })

  it('shows viewers who joins but offers no controls', async () => {
    await setup('viewer', MEMBERS, ['u2'])
    expect(await screen.findByRole('listitem', { name: 'Bo, not joining' })).toBeInTheDocument()
    expect(screen.getByRole('listitem', { name: 'Ada, joining' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
