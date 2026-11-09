import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Booking } from './api'
import { readBooking, readBookings } from './local'

export function useBookings(tripId: string): Booking[] | undefined {
  return useLive(() => readBookings(db, tripId), [tripId])
}

/** `null` once loaded and not on this device (deleted, other trip, never synced). */
export function useBooking(id: string): Booking | null | undefined {
  return useLive(() => readBooking(db, id), [id])
}

/** True while a local change to this booking has not reached the server (a ticket cannot be attached yet). */
export function useBookingPending(id: string): boolean {
  return useLive(async () => (await db.outbox.get(`bookings:${id}`)) !== undefined, [id]) ?? false
}
