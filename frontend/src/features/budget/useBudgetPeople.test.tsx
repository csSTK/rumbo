import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { db } from '../../shared/offline/db'
import { membersKey } from '../trips/members/storedMembers'
import { useBudgetPeople } from './hooks'

const T = 'trip-1'
const MEMBERS = [
  { user_id: 'u1', email: 'a@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'b@example.com', display_name: 'Bo', role: 'editor' },
]
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
)

async function seed(members: unknown[] | null) {
  await db.clearAll()
  await db.setMeta('cursor', 'c')
  await db.memberships.put({ trip_id: T, role: 'owner' })
  await db.trips.put({ id: T, version: 1, deleted_at: null, start_date: '2026-11-10', end_date: '2026-11-11', travel_style: 'road_trip', currency: 'EUR' } as never)
  await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: T, position: 0 } as never)
  if (members) await db.setMeta(membersKey(T), members)
}

afterEach(() => db.clearAll())

describe('useBudgetPeople', () => {
  it('is null while loading and never a one-person count for a two-member trip', async () => {
    await seed(MEMBERS)
    const seen: (number | null)[] = []
    const { result } = renderHook(() => {
      const peopleOn = useBudgetPeople(T)
      const value = peopleOn('2026-11-10')
      seen.push(value)
      return value
    }, { wrapper })
    await waitFor(() => expect(result.current).toBe(2))
    expect(seen[0]).toBeNull()
    expect(seen.filter((v) => v === 1)).toEqual([])
  })

  it('is one person once the member list is confirmed missing', async () => {
    await seed(null)
    const { result } = renderHook(() => useBudgetPeople(T)('2026-11-10'), { wrapper })
    await waitFor(() => expect(result.current).toBe(1))
  })
})
