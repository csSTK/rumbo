import type { OutboxEntry } from './db'

export const isCreate = (e: OutboxEntry) => e.base_version === null && !e.deleted

/** Whether the entry depends on a held row (see heldIds): some string in the entry's data is the id of a held row. */
export function dependsOnHeld(entry: OutboxEntry, held: ReadonlySet<string>): boolean {
  return Object.values(entry.data).some((v) => typeof v === 'string' && v !== entry.id && held.has(v))
}

/**
 * Ids of rows whose pending change is held back because a quarantined create is their root cause:
 * the quarantined creates themselves plus, transitively, entries whose data points at one of them.
 * Only creates count: the parent of a dependent does not exist on the server, so the dependent
 * cannot succeed. A quarantined edit of a synced row holds nothing. Dependents carry no flag of
 * their own, so releasing the parent releases them.
 */
export function heldIds(entries: readonly OutboxEntry[]): Set<string> {
  // A refused create holds nothing: what points at it gets its own answer, and its own text is kept if it has any.
  const held = new Set(entries.filter((e) => e.quarantined && !e.refused && isCreate(e)).map((e) => e.id))
  for (let grew = true; grew; ) {
    grew = false
    for (const e of entries) if (!held.has(e.id) && dependsOnHeld(e, held)) grew = !!held.add(e.id)
  }
  return held
}
