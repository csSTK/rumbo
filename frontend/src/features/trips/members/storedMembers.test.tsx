import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { type Member, membersQuery } from './api'
import { membersKey, StoredMembersSync, useStoredMembers, useTripMembers } from './storedMembers'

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
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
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

  it('stores the list once the membership row arrives after the members response', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    renderSync(client)
    await new Promise((r) => setTimeout(r, 30))
    expect(await db.getMeta(membersKey(TRIP))).toBeUndefined()
    await db.memberships.put({ trip_id: TRIP, role: 'editor' })
    await waitFor(() => expect(db.getMeta(membersKey(TRIP))).resolves.toEqual(MEMBERS))
  })

  it('does not rewrite the stored list when a pull re-puts the membership row', async () => {
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    renderSync(client)
    await waitFor(() => expect(db.getMeta(membersKey(TRIP))).resolves.toEqual(MEMBERS))
    const put = vi.spyOn(db.meta, 'put')
    await db.transaction('rw', db.memberships, async () => {
      // what applyPull does on every pull
      await db.memberships.clear()
      await db.memberships.bulkPut([{ trip_id: TRIP, role: 'owner' }])
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(put).not.toHaveBeenCalled()
    put.mockRestore()
  })

  describe('when the transaction fails', () => {
    async function failWith(error: Error) {
      const seen: unknown[] = []
      const listener = (reason: unknown) => seen.push(reason)
      // vitest's own handler would report the rejection as a run error; capture it here instead.
      const others = process.listeners('unhandledRejection')
      process.removeAllListeners('unhandledRejection')
      process.on('unhandledRejection', listener)
      await db.memberships.put({ trip_id: TRIP, role: 'owner' })
      const tx = vi.spyOn(db, 'transaction').mockRejectedValue(error)
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
      renderSync(client)
      await waitFor(() => expect(tx).toHaveBeenCalled())
      await new Promise((r) => setTimeout(r, 50))
      process.removeListener('unhandledRejection', listener)
      others.forEach((l) => process.on('unhandledRejection', l))
      tx.mockRestore()
      return seen
    }

    it('ignores a closed database (a wipe is under way)', async () => {
      const closed = Object.assign(new Error('closed'), { name: 'DatabaseClosedError' })
      expect(await failWith(closed)).toEqual([])
    })

    it('does not swallow any other error', async () => {
      const boom = new Error('boom')
      expect(await failWith(boom)).toEqual([boom])
    })
  })

  it('does not write a members response that arrives after the local data was wiped', async () => {
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderSync(client)
    await db.clearAll()
    await new Promise((r) => setTimeout(r, 30))
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    await new Promise((r) => setTimeout(r, 50))
    expect(await db.getMeta(membersKey(TRIP))).toBeUndefined()
  })

  it('does not write a members response for a trip that sync removed', async () => {
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderSync(client)
    await db.memberships.delete(TRIP)
    await db.meta.delete(membersKey(TRIP))
    await new Promise((r) => setTimeout(r, 30))
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    await new Promise((r) => setTimeout(r, 50))
    expect(await db.getMeta(membersKey(TRIP))).toBeUndefined()
  })
})

describe('useTripMembers', () => {
  function Names() {
    const members = useTripMembers(TRIP)
    return <p>{members ? members.map((m) => m.display_name).join(',') : 'none'}</p>
  }

  it('falls back to the stored list while offline', async () => {
    online.value = false
    await db.setMeta(membersKey(TRIP), MEMBERS)
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Names />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('Ada,Bo')).toBeInTheDocument()
  })
})
