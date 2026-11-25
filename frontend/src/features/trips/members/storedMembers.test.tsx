import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { type Member, membersQuery } from './api'
import { membersKey, StoredMembersSync, useStoredMembers } from './storedMembers'

const TRIP = 't1'
const MEMBERS: Member[] = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

const online = vi.hoisted(() => ({ value: true }))
vi.mock('../../../shared/offline/useOnlineStatus', () => ({ useOnlineStatus: () => online.value }))

function Reader() {
  const members = useStoredMembers(TRIP)
  return <p>{members ? members.map((m) => m.display_name).join(',') : 'none'}</p>
}

function renderSync(client: QueryClient) {
  render(
    <QueryClientProvider client={client}>
      <StoredMembersSync tripId={TRIP} />
      <Reader />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  await db.clearAll()
  online.value = true
})

describe('StoredMembersSync', () => {
  it('stores the member list when the trip loads, without any day view', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    renderSync(client)
    await waitFor(() => expect(db.getMeta(membersKey(TRIP))).resolves.toEqual(MEMBERS))
    expect(await screen.findByText('Ada,Bo')).toBeInTheDocument()
  })

  it('keeps the stored list when offline and nothing is fetched', async () => {
    online.value = false
    await db.setMeta(membersKey(TRIP), MEMBERS)
    renderSync(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
    expect(await screen.findByText('Ada,Bo')).toBeInTheDocument()
    expect(await db.getMeta(membersKey(TRIP))).toEqual(MEMBERS)
  })
})
