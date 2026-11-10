import { liveQuery } from 'dexie'
import { useEffect, useState } from 'react'
import { db as appDb, type OutboxEntry, type RumboDb, type SyncedRow } from './db'
import { syncEngine } from './instance'
import type { SyncEngine } from './sync'
import { dismissSyncError, useSyncErrors } from './syncState'
import './sync-warning.css'

const LABELS: Record<string, string> = {
  trips: 'trip',
  days: 'day',
  stops: 'stop',
  places: 'place',
  route_legs: 'route leg',
}

const SHOWN = ['title', 'name', 'notes', 'position'] as const

/** Short human summary of one side of a conflict. */
function summarize(values: Record<string, unknown>): string {
  const parts = SHOWN.filter((k) => values[k] != null && values[k] !== '').map((k) =>
    k === 'position' ? `position ${String(values[k])}` : String(values[k]),
  )
  return parts.length > 0 ? parts.join(', ') : 'no visible changes'
}

function describeEntry(entry: OutboxEntry): { label: string; mine: string; theirs: string } {
  const server: SyncedRow | null = entry.conflict!.row
  const label = LABELS[entry.table] ?? entry.table
  return {
    label,
    mine: entry.deleted ? 'deleted' : summarize(entry.data),
    theirs: !server ? 'not available' : server.deleted_at ? 'deleted' : summarize(server),
  }
}

/**
 * Warns when a local edit collided with a newer server version. Both versions are kept until the
 * user picks one per row: "Keep mine" overwrites the server's version, "Keep theirs" drops the edit.
 * Rows the server refused outright are listed too, until dismissed.
 */
export function SyncConflictWarning({
  db = appDb,
  engine = syncEngine,
}: {
  db?: RumboDb
  engine?: SyncEngine
}) {
  const [conflicts, setConflicts] = useState<OutboxEntry[]>([])
  const [held, setHeld] = useState<OutboxEntry[]>([])
  const [dismissed, setDismissed] = useState<Set<string>>(new Set())
  const errors = useSyncErrors()

  useEffect(() => {
    const subscription = liveQuery(() =>
      db.outbox.toArray().then((all) => all.filter((e) => e.conflict)),
    ).subscribe({ next: setConflicts, error: () => setConflicts([]) })
    return () => subscription.unsubscribe()
  }, [db])

  // Quarantined entries live in Dexie, so the warning survives a reload.
  useEffect(() => {
    const subscription = liveQuery(() =>
      db.outbox.toArray().then((all) => all.filter((e) => e.quarantined)),
    ).subscribe({ next: setHeld, error: () => setHeld([]) })
    return () => subscription.unsubscribe()
  }, [db])

  const quarantined = held.filter((e) => !dismissed.has(e.key))
  if (conflicts.length === 0 && errors.length === 0 && quarantined.length === 0) return null

  return (
    <section className="sync-warning" role="alert" aria-label="Sync problems">
      {conflicts.length > 0 && (
        <p className="sync-warning__title">
          {conflicts.length === 1
            ? 'A change you made offline clashes with a newer version.'
            : `${conflicts.length} changes you made offline clash with newer versions.`}
        </p>
      )}
      <ul className="sync-warning__list">
        {conflicts.map((entry) => {
          const { label, mine, theirs } = describeEntry(entry)
          return (
            <li key={entry.key} className="sync-warning__row">
              <p className="sync-warning__text">
                <strong>Your {label}:</strong> {mine}
                <br />
                <strong>Newer version:</strong> {theirs}
              </p>
              <div className="sync-warning__actions">
                <button
                  type="button"
                  className="sync-warning__button"
                  onClick={() => void engine.resolveConflict(entry.key, 'theirs')}
                >
                  Keep theirs
                </button>
                <button
                  type="button"
                  className="sync-warning__button sync-warning__button--primary"
                  onClick={() => void engine.resolveConflict(entry.key, 'mine')}
                >
                  Keep mine
                </button>
              </div>
            </li>
          )
        })}
        {quarantined.map((entry) => (
          <li key={`quarantined:${entry.key}`} className="sync-warning__row">
            <p className="sync-warning__text">
              A {LABELS[entry.table] ?? entry.table} change could not be synced and is on hold. Edit it again to retry.
            </p>
            <div className="sync-warning__actions">
              <button
                type="button"
                className="sync-warning__button"
                onClick={() => setDismissed((d) => new Set(d).add(entry.key))}
              >
                Dismiss
              </button>
            </div>
          </li>
        ))}
        {errors.map((error) => (
          <li key={`${error.table}:${error.id}:${error.code}`} className="sync-warning__row">
            <p className="sync-warning__text">
              A {LABELS[error.table] ?? error.table} change was not saved ({error.code}).
            </p>
            <div className="sync-warning__actions">
              <button type="button" className="sync-warning__button" onClick={() => dismissSyncError(error)}>
                Dismiss
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
