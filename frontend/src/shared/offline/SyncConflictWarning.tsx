import { liveQuery } from 'dexie'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { db as appDb, type OutboxEntry, type RumboDb, type SyncedRow } from './db'
import { syncEngine } from './instance'
import type { SyncEngine } from './sync'
import { dismissSyncError, useSyncErrors } from './syncState'
import './sync-warning.css'

type T = TFunction<'offline'>

const TABLES = ['trips', 'days', 'stops', 'places', 'route_legs']

function tableLabel(table: string, t: T): string {
  return TABLES.includes(table) ? t(`tables.${table}`) : table
}

const SHOWN = ['title', 'name', 'notes', 'position'] as const

/**
 * Identifies one quarantine episode of an outbox entry. Every edit bumps `rev` and releases the
 * quarantine, so a dismissal of an earlier episode never hides a later re-quarantine.
 */
const episodeId = (entry: OutboxEntry) => `${entry.key}#${entry.rev}`

/** Short human summary of one side of a conflict. */
function summarize(values: Record<string, unknown>, t: T): string {
  const parts = SHOWN.filter((k) => values[k] != null && values[k] !== '').map((k) =>
    k === 'position' ? t('position', { value: String(values[k]) }) : String(values[k]),
  )
  return parts.length > 0 ? parts.join(', ') : t('noChanges')
}

function describeEntry(entry: OutboxEntry, t: T): { label: string; mine: string; theirs: string } {
  const server: SyncedRow | null = entry.conflict!.row
  const label = tableLabel(entry.table, t)
  return {
    label,
    mine: entry.deleted ? t('deleted') : summarize(entry.data, t),
    theirs: !server ? t('notAvailable') : server.deleted_at ? t('deleted') : summarize(server, t),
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
  const { t } = useTranslation('offline')
  const [conflicts, setConflicts] = useState<OutboxEntry[]>([])
  const [held, setHeld] = useState<OutboxEntry[]>([])
  const [confirming, setConfirming] = useState<string | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const discardRef = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)
  // Opening the confirm moves focus to the safe choice; cancelling hands it back to "Discard change".
  useEffect(() => {
    if (confirming !== null) cancelRef.current?.focus()
    else if (returnFocus.current) {
      returnFocus.current = false
      discardRef.current?.focus()
    }
  }, [confirming])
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

  const quarantined = held.filter((e) => !dismissed.has(episodeId(e)))
  if (conflicts.length === 0 && errors.length === 0 && quarantined.length === 0) return null

  return (
    <section className="sync-warning" role="alert" aria-label={t('problems')}>
      {conflicts.length > 0 && (
        <p className="sync-warning__title">
          {t('conflictTitle', { count: conflicts.length })}
        </p>
      )}
      <ul className="sync-warning__list">
        {conflicts.map((entry) => {
          const { label, mine, theirs } = describeEntry(entry, t)
          return (
            <li key={entry.key} className="sync-warning__row">
              <p className="sync-warning__text">
                <strong>{t('yours', { label })}</strong> {mine}
                <br />
                <strong>{t('newer')}</strong> {theirs}
              </p>
              <div className="sync-warning__actions">
                <button
                  type="button"
                  className="sync-warning__button"
                  onClick={() => void engine.resolveConflict(entry.key, 'theirs')}
                >
                  {t('keepTheirs')}
                </button>
                <button
                  type="button"
                  className="sync-warning__button sync-warning__button--primary"
                  onClick={() => void engine.resolveConflict(entry.key, 'mine')}
                >
                  {t('keepMine')}
                </button>
              </div>
            </li>
          )
        })}
        {quarantined.map((entry) => (
          <li key={`quarantined:${entry.key}`} className="sync-warning__row">
            <p className="sync-warning__text">
              {confirming === entry.key
                ? t('discardConfirm', { label: tableLabel(entry.table, t) })
                : t('held', { label: tableLabel(entry.table, t) })}
            </p>
            <div className="sync-warning__actions">
              {confirming === entry.key ? (
                <>
                  <button
                    ref={cancelRef}
                    type="button"
                    className="sync-warning__button"
                    onClick={() => {
                      returnFocus.current = true
                      setConfirming(null)
                    }}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="button"
                    className="sync-warning__button sync-warning__button--danger"
                    onClick={() => {
                      setConfirming(null)
                      void engine.discardChange(entry.key)
                    }}
                  >
                    {t('discard')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="sync-warning__button"
                    onClick={() => setDismissed((d) => new Set(d).add(episodeId(entry)))}
                  >
                    {t('dismiss')}
                  </button>
                  <button
                    ref={discardRef}
                    type="button"
                    className="sync-warning__button"
                    onClick={() => setConfirming(entry.key)}
                  >
                    {t('discardChange')}
                  </button>
                </>
              )}
            </div>
          </li>
        ))}
        {errors.map((error) => (
          <li key={`${error.table}:${error.id}:${error.code}`} className="sync-warning__row">
            <p className="sync-warning__text">
              {t('notSaved', { label: tableLabel(error.table, t), code: error.code })}
            </p>
            <div className="sync-warning__actions">
              <button type="button" className="sync-warning__button" onClick={() => dismissSyncError(error)}>
                {t('dismiss')}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
