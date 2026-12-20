import { useSyncExternalStore } from 'react'
import type { SyncTableName } from './db'

/** A local change the server refused for good (not allowed, invalid, gone). */
export interface SyncError {
  table: SyncTableName
  id: string
  code: string
  message?: string
  /** A refused expense create (`booking_expense_exists`): the booking it was for and its trip, kept because the local expense is dropped. Absent on older errors. */
  bookingId?: string
  tripId?: string
}

let errors: SyncError[] = []
const listeners = new Set<() => void>()

function emit(next: SyncError[]) {
  errors = next
  for (const l of listeners) l()
}

export const getSyncErrors = () => errors
export const addSyncErrors = (added: SyncError[]) => added.length > 0 && emit([...errors, ...added])
export const dismissSyncError = (error: SyncError) => emit(errors.filter((e) => e !== error))
export const clearSyncErrors = () => emit([])

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useSyncErrors(): SyncError[] {
  return useSyncExternalStore(subscribe, getSyncErrors)
}

let blocked = false
const blockedListeners = new Set<() => void>()

export const getSyncBlocked = () => blocked
/** The server refuses sync (403) even after a session refresh: the banner offers a retry. */
export function setSyncBlocked(next: boolean) {
  if (blocked === next) return
  blocked = next
  for (const l of blockedListeners) l()
}

function subscribeBlocked(listener: () => void) {
  blockedListeners.add(listener)
  return () => blockedListeners.delete(listener)
}

export function useSyncBlocked(): boolean {
  return useSyncExternalStore(subscribeBlocked, getSyncBlocked)
}
