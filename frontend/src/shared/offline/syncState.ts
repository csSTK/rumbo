import { useSyncExternalStore } from 'react'
import type { SyncTableName } from './db'

/** A local change the server refused for good (not allowed, invalid, gone). */
export interface SyncError {
  table: SyncTableName
  id: string
  code: string
  message?: string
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
