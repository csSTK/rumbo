import { useState } from 'react'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { USER_KEY } from '../../shared/offline/userKey'
import type { Booking } from './api'

/** A booking is mine when I travel on it, or when it is for everyone (no travellers listed). */
export function isMine(booking: Pick<Booking, 'traveller_ids'>, me: string): boolean {
  const ids = booking.traveller_ids ?? []
  return ids.length === 0 || ids.includes(me)
}

const key = (tripId: string) => `rumbo:bookings-mine:${tripId}`

/** Remembered Everyone / Mine choice of a trip; false when nothing is stored or storage is unavailable. */
export function readMineFilter(tripId: string): boolean {
  try {
    return localStorage.getItem(key(tripId)) === '1'
  } catch {
    return false
  }
}

export function writeMineFilter(tripId: string, mine: boolean): void {
  try {
    if (mine) localStorage.setItem(key(tripId), '1')
    else localStorage.removeItem(key(tripId))
  } catch {
    // storage unavailable: the choice just lasts for this screen
  }
}

/** The signed-in user's id from the local store (works offline); undefined until known. */
export function useMyId(): string | undefined {
  return useLive(async () => (await db.getMeta<string>(USER_KEY)) ?? null, [])  ?? undefined
}

/** The per-trip Everyone / Mine choice, remembered in localStorage. */
export function useMineFilter(tripId: string): [boolean, (mine: boolean) => void] {
  const [mine, setMine] = useState(() => readMineFilter(tripId))
  return [mine, (value) => { setMine(value); writeMineFilter(tripId, value) }]
}
