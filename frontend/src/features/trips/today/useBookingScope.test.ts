import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../../shared/offline/db'
import { USER_KEY } from '../../../shared/offline/userKey'
import type { Booking } from '../../bookings/api'
import { useBookingScope } from './useBookingScope'

const TRIP = 't1'
const everyone = { id: 'all', traveller_ids: [] } as unknown as Booking
const mineOnly = { id: 'mine', traveller_ids: ['u1'] } as unknown as Booking
const others = { id: 'other', traveller_ids: ['u2'] } as unknown as Booking
const list = [everyone, mineOnly, others]

beforeEach(async () => {
  localStorage.clear()
  await db.clearAll()
})

describe('useBookingScope', () => {
  it('keeps every booking under Everyone', async () => {
    await db.setMeta(USER_KEY, 'u1')
    const { result } = renderHook(() => useBookingScope(TRIP))
    expect(result.current.mine).toBe(false)
    expect(result.current.ready).toBe(true)
    expect(result.current.inScope(list)).toEqual(list)
  })

  it('keeps bookings for everyone and for me under Mine', async () => {
    await db.setMeta(USER_KEY, 'u1')
    localStorage.setItem(`rumbo:bookings-mine:${TRIP}`, '1')
    const { result } = renderHook(() => useBookingScope(TRIP))
    expect(result.current.mine).toBe(true)
    // The user id comes from a live Dexie read, which can take more than one tick under load.
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.inScope(list)).toEqual([everyone, mineOnly])
  })

  it('is not ready under Mine until the user id is known', async () => {
    localStorage.setItem(`rumbo:bookings-mine:${TRIP}`, '1')
    const { result } = renderHook(() => useBookingScope(TRIP))
    expect(result.current.mine).toBe(true)
    expect(result.current.ready).toBe(false)
  })

  it('stores the choice when switched', async () => {
    await db.setMeta(USER_KEY, 'u1')
    const { result } = renderHook(() => useBookingScope(TRIP))
    act(() => result.current.setMine(true))
    expect(result.current.mine).toBe(true)
    expect(localStorage.getItem(`rumbo:bookings-mine:${TRIP}`)).toBe('1')
  })
})
