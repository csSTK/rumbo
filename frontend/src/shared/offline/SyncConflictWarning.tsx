import { liveQuery } from 'dexie'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { db as appDb, type OutboxEntry, type RumboDb, type SyncedRow } from './db'
import { bookingTitle } from '../../features/bookings/transport'
import type { Booking } from '../../features/bookings/api'
import { useFormatters } from '../i18n'
import type { Formatters } from '../i18n/formatters'
import { syncEngine } from './instance'
import { isHeldDeletion, UNDO_REFUSALS } from './outbox'
import type { SyncEngine } from './sync'
import { refusalReason, tableLabel } from './syncLabels'
import { dismissSyncError, useSyncErrors, type SyncError } from './syncState'
import './sync-warning.css'

type T = TFunction<'offline'>

/** A name lookup that has not answered by then no longer holds its row back. */
const LOOKUP_TIMEOUT_MS = 2000

/** The line for a change the server refused: known codes get their own text, others the generic one with the code. */
function refusedText(error: SyncError, t: T, name?: string | null, bookingName?: string | null): string {
  if (UNDO_REFUSALS.includes(error.code)) return t(`undoRefused.${error.code as 'undo_has_content' | 'undo_outdated'}`)
  if (error.code === 'booking_expense_exists') {
    return bookingName ? t('bookingExpenseExistsNamed', { name: bookingName }) : t('bookingExpenseExists')
  }
  if (error.code === 'undo_edit_lost') return t('undoEditLost', { label: labelWithName(error.table, name, t) })
  return t('notSaved', { label: labelWithName(error.table, name, t), reason: refusalReason(error.code, t) })
}

/** Bookkeeping columns that never count as a difference. */
const METADATA = ['id', 'version', 'created_at', 'updated_at', 'deleted_at']

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/
const PLAIN_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Canonical form for comparing a value from the outbox with the server's: empty values (null,
 * undefined, '') are one thing, object keys are sorted, instants compare as epoch ms whatever their
 * offset notation, and plain numeric strings equal their number ("12.50" vs 12.5).
 */
function canonical(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value === 'string') {
    if (ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value))) return `@${Date.parse(value)}`
    if (PLAIN_NUMBER.test(value)) return String(Number(value))
    return JSON.stringify(value)
  }
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v) ?? 'null').join(',')}]`
  if (typeof value === 'object') {
    const parts = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([k, v]) => {
        const c = canonical(v)
        return c === null ? [] : [`${JSON.stringify(k)}:${c}`]
      })
    return `{${parts.join(',')}}`
  }
  return JSON.stringify(value)
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)

/**
 * Identifies one quarantine episode of an outbox entry. Every edit bumps `rev` and releases the
 * quarantine, so a dismissal of an earlier episode never hides a later re-quarantine.
 */
const episodeId = (entry: OutboxEntry) => `${entry.key}#${entry.rev}`

/** Tables whose rows are personal writing: the warning names them by label only, never by their content. */
const UNNAMED_TABLES: readonly string[] = ['private_notes', 'journal_entries']

/** Tables whose rows carry only a `place_id`: the place's name names them (as for stays). */
const PLACE_TABLES: readonly string[] = ['stays', 'stops', 'lodgings', 'wishlist_items']

/** A column of the entry's row: the change itself first, then the local row, the row before the change, the server's row. */
const column = (entry: OutboxEntry, row: SyncedRow | undefined, key: string): unknown =>
  entry.data[key] ?? row?.[key] ?? entry.before?.[key] ?? entry.conflict?.row?.[key]

function entityName(entry: OutboxEntry, row: SyncedRow | undefined, t: T, placeName?: string, bookingName?: string): string | null {
  if (UNNAMED_TABLES.includes(entry.table)) return null
  if (PLACE_TABLES.includes(entry.table)) return placeName ?? null
  if (entry.table === 'bookings') return bookingName ?? null
  const pick = (k: string) => {
    const v = column(entry, row, k)
    return typeof v === 'string' && v !== '' ? v : null
  }
  if (entry.table === 'days') {
    const position = column(entry, row, 'position')
    return typeof position === 'number' ? t('dayName', { n: position + 1 }) : null
  }
  // Expenses and settlements carry no name of their own.
  return pick('name') ?? pick('title')
}

interface BookingTarget {
  to: '/trips/$tripId/bookings/$bookingId'
  params: { tripId: string; bookingId: string }
}

/** Vertical margins of the panel (its box height excludes them). */
const panelMargins = (el: HTMLElement) => {
  const style = getComputedStyle(el)
  return (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0)
}

const isOpaque = (field: string, value: unknown) =>
  field.endsWith('_id') || (typeof value === 'string' && UUID.test(value)) || (typeof value === 'object' && value !== null)

function formatValue(field: string, value: unknown, t: T, f: Formatters, kindLabel: (v: string) => string | null): string {
  if (value == null || value === '') return t('empty')
  if (typeof value === 'string') {
    if (field === 'kind') return kindLabel(value) ?? value
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return f.formatDate(value)
    if (ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value))) return f.formatDateTime(value)
  }
  if (field === 'position' && typeof value === 'number') return String(value + 1)
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

interface FieldChange {
  field: string
  mine: string
  theirs: string
  /** Ids, links and structured values: shown as "changed" without their raw content. */
  summary: boolean
}

interface ConflictView {
  entry: OutboxEntry
  name: string | null
  /** `rev` of the outbox entry this view was built from. */
  rev: number
  changes: FieldChange[]
}

/** Only fields whose value differs between my edit and the server's row. */
function differences(entry: OutboxEntry, t: T, f: Formatters, kindLabel: (v: string) => string | null): FieldChange[] {
  const server = entry.conflict?.row
  if (entry.deleted || !server || server.deleted_at) return []
  return Object.keys(entry.data).filter((f) => !METADATA.includes(f) && !same(entry.data[f], server[f])).map((field) => ({
    field,
    mine: formatValue(field, entry.data[field], t, f, kindLabel),
    theirs: formatValue(field, server[field], t, f, kindLabel),
    summary: isOpaque(field, entry.data[field]) || isOpaque(field, server[field]),
  }))
}

/** The name of the row an outbox entry (or a refused change, as an entry without data) is about, if one is known. */
async function nameOf(db: RumboDb, entry: OutboxEntry, t: T): Promise<{ row: SyncedRow | undefined; name: string | null }> {
  const tables = db as unknown as Record<string, { get(id: string): Promise<SyncedRow | undefined> } | undefined>
  const row = await tables[entry.table]?.get(entry.id)
  const placeName = async (id: unknown) => {
    const place = typeof id === 'string' ? await db.places.get(id) : undefined
    return typeof place?.name === 'string' && place.name !== '' ? place.name : undefined
  }
  if (PLACE_TABLES.includes(entry.table)) {
    return { row, name: entityName(entry, row, t, await placeName(column(entry, row, 'place_id'))) }
  }
  if (entry.table === 'bookings') {
    // The same title the Bookings list shows ('IC 521 · Lisboa → Porto', else provider, else type).
    const merged = { ...entry.conflict?.row, ...entry.before, ...row, ...entry.data } as unknown as Booking
    const places = new Map<string, { name: string }>()
    for (const id of [merged.start_place_id, merged.end_place_id]) {
      const name = await placeName(id)
      if (id && name) places.set(id, { name })
    }
    return { row, name: entityName(entry, row, t, undefined, row || entry.before || entry.conflict?.row ? bookingTitle(merged, places) : undefined) }
  }
  return { row, name: entityName(entry, row, t) }
}

/** The label of a table with the row's name when known ("stop “Louvre”"), else the label alone. */
const labelWithName = (table: string, name: string | null | undefined, t: T) =>
  name ? t('entity', { label: tableLabel(table, t), name }) : tableLabel(table, t)

async function describeEntry(db: RumboDb, entry: OutboxEntry, t: T, f: Formatters, kindLabel: (v: string) => string | null): Promise<ConflictView> {
  const { name } = await nameOf(db, entry, t)
  return { entry, rev: entry.rev, name, changes: differences(entry, t, f, kindLabel) }
}

/** A real clash: a deletion or missing row on either side, or at least one differing field. */
const isReal = (v: ConflictView) =>
  v.entry.deleted || !v.entry.conflict?.row || !!v.entry.conflict.row.deleted_at || v.changes.length > 0

/**
 * Warns when a local edit collided with a newer server version. Both versions are kept until the
 * user picks one per row: "Keep mine" overwrites the server's version, "Keep theirs" drops the edit.
 * Rows the server refused outright are listed too, until dismissed.
 */
export function SyncConflictWarning({
  db = appDb,
  engine = syncEngine,
  navigate,
}: {
  db?: RumboDb
  engine?: SyncEngine
  /** Opens a route; the panel sits outside the router, so App passes it. Without it a link click is left to the browser. */
  navigate?: (target: BookingTarget) => void
}) {
  const { t, i18n } = useTranslation('offline')
  const uid = useId()
  const textId = (key: string) => `${uid}-${key}`
  const formatters = useFormatters()
  // Stop kinds and lodging kinds share the field name; a code with no label is shown as is.
  const kindLabel = useCallback(
    (v: string) => (i18n.exists(`common:stopKind.${v}`) ? i18n.t(`common:stopKind.${v}`) : i18n.exists(`day:lodging.kind.${v}`) ? i18n.t(`day:lodging.kind.${v}`) : null),
    [i18n, i18n.language],
  )
  const [entries, setEntries] = useState<OutboxEntry[]>([])
  const [views, setViews] = useState<ConflictView[]>([])
  const [held, setHeld] = useState<OutboxEntry[]>([])
  // Names of held rows and refused changes. A present key means the lookup settled (the name, or null when none is known,
  // the read failed or it took too long); a row is shown only then, so a screen reader hears it once, with its name.
  const [names, setNames] = useState<Record<string, string | null>>({})
  const [confirming, setConfirming] = useState<string | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const discardRefs = useRef(new Map<string, HTMLButtonElement | null>())
  const returnFocus = useRef<string | null>(null)
  // Opening the confirm moves focus to the safe choice; cancelling hands it back to that row's "Discard change".
  useEffect(() => {
    if (confirming !== null) cancelRef.current?.focus()
    else if (returnFocus.current !== null) {
      discardRefs.current.get(returnFocus.current)?.focus()
      returnFocus.current = null
    }
  }, [confirming])
  const [dismissed, setDismissed] = useState<Set<string>>(new Set())
  useEffect(() => {
    const subscription = liveQuery(() =>
      db.outbox.toArray().then((all) => all.filter((e) => e.conflict)),
    ).subscribe({ next: setEntries, error: () => setEntries([]) })
    return () => subscription.unsubscribe()
  }, [db])

  // Quarantined entries live in Dexie, so the warning survives a reload.
  useEffect(() => {
    const subscription = liveQuery(() =>
      db.outbox.toArray().then((all) => all.filter((e) => e.quarantined)),
    ).subscribe({ next: setHeld, error: () => setHeld([]) })
    return () => subscription.unsubscribe()
  }, [db])

  // Name each conflicted row and keep only the fields that differ.
  useEffect(() => {
    let live = true
    void Promise.all(entries.map((e) => describeEntry(db, e, t, formatters, kindLabel))).then((all) => live && setViews(all))
    return () => {
      live = false
    }
  }, [entries, db, t, formatters, kindLabel])
  // Names for held rows and refused changes, from the local row (or the one kept before the change).
  const errors = useSyncErrors()
  useEffect(() => {
    let live = true
    const bare = (table: SyncError['table'], id: string): OutboxEntry => ({ key: `${table}:${id}`, table, id, base_version: null, deleted: false, data: {}, rev: 0 })
    const targets = [
      ...held.map((e) => [`held:${e.key}`, e] as const),
      ...errors.map((e) => [`error:${e.table}:${e.id}`, bare(e.table, e.id)] as const),
      // A refused booking expense is described by the booking it clashed with.
      ...errors.flatMap((e) => (e.bookingId ? [[`booking:${e.table}:${e.id}`, bare('bookings', e.bookingId)] as const] : [])),
    ]
    const ids: string[] = targets.map(([id]) => id)
    // A row that is gone and comes back (dismissed and refused again, released and held again) is looked up afresh.
    setNames((prev) => (Object.keys(prev).every((k) => ids.includes(k)) ? prev : Object.fromEntries(Object.entries(prev).filter(([k]) => ids.includes(k)))))
    // Whatever is still unsettled shows with its label alone: the database closed (sign-out, unmount), a read failed or it hangs.
    const settleRest = () => live && setNames((prev) => ({ ...Object.fromEntries(ids.map((id) => [id, null])), ...prev }))
    const timer = setTimeout(settleRest, LOOKUP_TIMEOUT_MS)
    void Promise.all(targets.map(async ([id, entry]) => [id, (await nameOf(db, entry, t)).name] as const)).then(
      (all) => live && setNames((prev) => ({ ...prev, ...Object.fromEntries(all) })),
      settleRest,
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [held, errors, db, t])
  const bookingNameOf = (error: SyncError) => (error.bookingId && error.tripId ? names[`booking:${error.table}:${error.id}`] : null)
  const conflicts = views.filter(isReal)
  const fieldLabel = (field: string) => (i18n.exists(`offline:fields.${field}`) ? t(`fields.${field}`) : t('fieldOther'))

  // A clash whose values are all equal needs no decision: the server's version is the same, so take it.
  // Only while the entry is still at the revision the view was built from; a newer edit is left alone.
  const resolved = useRef(new Set<string>())
  useEffect(() => {
    for (const v of views) {
      const id = `${v.entry.key}#${v.rev}`
      if (isReal(v) || resolved.current.has(id)) continue
      resolved.current.add(id)
      engine.resolveConflict(v.entry.key, 'theirs', v.rev).catch((error: unknown) => {
        console.error('Could not resolve an unchanged sync conflict', { key: v.entry.key }, error)
      })
    }
  }, [views, engine])

  const quarantined = held.filter((e) => !dismissed.has(episodeId(e)) && `held:${e.key}` in names)
  // The changes of a refused undo are rejected together: one line says it, not one per row.
  const isRepeat = (e: SyncError, i: number) => UNDO_REFUSALS.includes(e.code) && errors.findIndex((o) => o.code === e.code) !== i
  const refused = errors.filter((e, i) => !isRepeat(e, i) && `error:${e.table}:${e.id}` in names)
  const dismiss = (error: SyncError) =>
    UNDO_REFUSALS.includes(error.code) ? errors.filter((e) => e.code === error.code).forEach(dismissSyncError) : dismissSyncError(error)
  const visible = conflicts.length > 0 || refused.length > 0 || quarantined.length > 0
  // Fixed layers of the trip screens start below the panel instead of under it. A layout effect (no dependency list: the
  // height can change with any render), so the property is set and removed in the commit that shows or hides the panel,
  // never a frame later with the fixed layers at the wrong height.
  const panelRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const root = document.documentElement
    const panel = panelRef.current
    if (!visible || !panel) {
      root.style.removeProperty('--sync-warning-offset')
      return
    }
    const publish = () => root.style.setProperty('--sync-warning-offset', `${panel.offsetHeight + panelMargins(panel)}px`)
    publish()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish)
    observer?.observe(panel)
    return () => {
      observer?.disconnect()
      root.style.removeProperty('--sync-warning-offset')
    }
  })

  if (!visible) return null

  return (
    <section ref={panelRef} className="sync-warning" role="region" aria-label={t('problems')}>
      {conflicts.length > 0 && (
        <p className="sync-warning__title">
          {t('conflictTitle', { count: conflicts.length })}
        </p>
      )}
      <ul className="sync-warning__list">
        {conflicts.map(({ entry, name, changes }) => {
          const label = tableLabel(entry.table, t)
          return (
            <li key={entry.key} className="sync-warning__row">
              <p id={textId(`c:${entry.key}`)} role="alert" className="sync-warning__text">
                <strong>{name ? t('entity', { label, name }) : label}</strong>
                {entry.deleted && <span className="sync-warning__line">{t('youDeleted')}</span>}
                {!entry.deleted && entry.conflict?.row?.deleted_at && (
                  <span className="sync-warning__line">{t('theyDeleted')}</span>
                )}
                {!entry.deleted && !entry.conflict?.row && <span className="sync-warning__line">{t('notAvailable')}</span>}
                {changes.map((c) => (
                  <span key={c.field} className="sync-warning__line">
                    {c.summary
                      ? t('changedField', { field: fieldLabel(c.field) })
                      : t('change', { field: fieldLabel(c.field), mine: c.mine, theirs: c.theirs })}
                  </span>
                ))}
              </p>
              <div className="sync-warning__actions">
                <button
                  type="button"
                  aria-describedby={textId(`c:${entry.key}`)}
                  className="sync-warning__button"
                  onClick={() => void engine.resolveConflict(entry.key, 'theirs')}
                >
                  {t('keepTheirs')}
                </button>
                <button
                  type="button"
                  aria-describedby={textId(`c:${entry.key}`)}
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
            <p id={textId(`q:${entry.key}`)} role="alert" className="sync-warning__text">
              {confirming === entry.key
                ? t('discardConfirm', { label: labelWithName(entry.table, names[`held:${entry.key}`], t) })
                : t(isHeldDeletion(entry) ? 'heldDeletion' : 'held', { label: labelWithName(entry.table, names[`held:${entry.key}`], t) })}
            </p>
            <div className="sync-warning__actions">
              {confirming === entry.key ? (
                <>
                  <button
                    ref={cancelRef}
                    type="button"
                    aria-describedby={textId(`q:${entry.key}`)}
                    className="sync-warning__button"
                    onClick={() => {
                      returnFocus.current = entry.key
                      setConfirming(null)
                    }}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="button"
                    aria-describedby={textId(`q:${entry.key}`)}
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
                    aria-describedby={textId(`q:${entry.key}`)}
                    className="sync-warning__button"
                    onClick={() => setDismissed((d) => new Set(d).add(episodeId(entry)))}
                  >
                    {t('dismiss')}
                  </button>
                  <button
                    ref={(el) => void discardRefs.current.set(entry.key, el)}
                    type="button"
                    aria-describedby={textId(`q:${entry.key}`)}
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
        {refused.map((error) => (
          <li key={`${error.table}:${error.id}:${error.code}`} className="sync-warning__row">
            <p id={textId(`e:${error.table}:${error.id}:${error.code}`)} role="alert" className="sync-warning__text">
              {refusedText(error, t, names[`error:${error.table}:${error.id}`], bookingNameOf(error))}
            </p>
            <div className="sync-warning__actions">
              <button
                type="button"
                aria-describedby={textId(`e:${error.table}:${error.id}:${error.code}`)}
                className="sync-warning__button"
                onClick={() => dismiss(error)}
              >
                {t('dismiss')}
              </button>
              {error.bookingId && error.tripId && bookingNameOf(error) && (
                <a
                  aria-describedby={textId(`e:${error.table}:${error.id}:${error.code}`)}
                  className="sync-warning__button sync-warning__link"
                  href={`/trips/${error.tripId}/bookings/${error.bookingId}`}
                  onClick={(event) => {
                    // A plain click goes through the router; modified clicks keep the browser's behaviour.
                    if (!navigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                    event.preventDefault()
                    navigate({ to: '/trips/$tripId/bookings/$bookingId', params: { tripId: error.tripId!, bookingId: error.bookingId! } })
                  }}
                >
                  {t('openBooking')}
                </a>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
