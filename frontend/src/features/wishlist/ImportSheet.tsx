import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { Sheet } from '../../shared/ui/Sheet'
import type { Bbox, PlaceResult } from '../trips/api'
import { AddStop } from '../trips/day/AddStop'
import { formatDistance } from '../trips/day/stats'
import '../trips/create-trip-sheet.css'
import '../trips/day/day.css'
import { importPreview, IMPORT_ERROR_CODES, type ImportCandidate, type ImportCommitItem, type ImportPreviewRow } from './api'
import { commitImport } from './hooks'
import './wishlist.css'

const MAX_FILE_BYTES = 2 * 1024 * 1024
/** A commit with no answer by then has an unknown outcome: the sheet can be closed, adding again stays off. */
const COMMIT_SLOW_MS = 30_000

/** The translation key of an import failure: a known server code, else network or a generic text. */
function errorKey(error: unknown): string {
  if (error instanceof ApiError) {
    return (IMPORT_ERROR_CODES as readonly string[]).includes(error.code) ? error.code : 'other'
  }
  return 'network'
}

interface ReviewRow {
  row: ImportPreviewRow
  candidate: ImportCandidate | null
  selected: boolean
  finding: boolean
}

/** A row can be added only with a candidate and a status other than unmatched. */
function isLocated({ row, candidate }: ReviewRow): boolean {
  return candidate !== null && row.status !== 'unmatched'
}

function toReviewRow(row: ImportPreviewRow): ReviewRow {
  const located = row.candidate !== null && row.status !== 'unmatched'
  return { row, candidate: row.candidate, selected: located && row.status === 'matched' && !row.flag, finding: false }
}

/**
 * Preselects rows as usual, but at most `quota` of the coordinate-only rows (each creates a new place
 * against today's quota); the rest start unticked. Returns how many were held back.
 */
function applyQuota(rows: ReviewRow[], quota: number): { rows: ReviewRow[]; heldBack: number } {
  let left = Math.max(0, quota)
  let heldBack = 0
  const next = rows.map((r) => {
    if (!r.selected || r.candidate?.place_id) return r
    if (left > 0) {
      left -= 1
      return r
    }
    heldBack += 1
    return { ...r, selected: false }
  })
  return { rows: next, heldBack }
}

const FOCUSABLE = ':is(button, input):not(:disabled)'

function commitItem({ row, candidate }: ReviewRow): ImportCommitItem | null {
  if (!candidate) return null
  const note = row.note ? { note: row.note } : {}
  if (candidate.place_id) return { place_id: candidate.place_id, ...note }
  return { name: candidate.name, latitude: candidate.latitude, longitude: candidate.longitude, ...note }
}

/** 'Import from Google Maps' for editors: online only, disabled with a hint offline. */
export function ImportButton({ tripId, near, bbox }: { tripId: string; near: [number, number] | null; bbox: Bbox | null }) {
  const { t } = useTranslation('wishlist')
  const online = useOnlineStatus()
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<number | null>(null)
  // Which opening is current: the late answer of a closed sheet may report its result but never closes a newer sheet.
  const [openId, setOpenId] = useState(0)
  const current = useRef(0)
  current.current = openId
  return (
    <div className="wishlist__import">
      <button type="button" className="sheet__button sheet__button--quiet" disabled={!online} onClick={() => {
          setResult(null)
          setOpenId((id) => id + 1)
          setOpen(true)
        }}>
        {t('import.action')}
      </button>
      {!online && <p className="wishlist__meta">{t('import.offline')}</p>}
      <p role="status" className="wishlist__meta">
        {result === null ? '' : result > 0 ? t('import.resultAdded', { count: result }) : t('import.resultNone')}
      </p>
      {open && (
        <ImportSheet
          tripId={tripId}
          near={near}
          bbox={bbox}
          onClose={() => setOpen(false)}
          onDone={(added) => {
            setResult(added)
            if (current.current === openId) setOpen(false)
          }}
        />
      )}
    </div>
  )
}

/**
 * Uploads a Google Takeout export for a preview, lets the user review and fix the rows, and saves
 * only the selected located ones on confirm. Nothing is stored before that.
 */
function ImportSheet({
  tripId,
  near,
  bbox,
  onClose,
  onDone,
}: {
  tripId: string
  near: [number, number] | null
  bbox: Bbox | null
  onClose: () => void
  onDone: (added: number) => void
}) {
  const { t } = useTranslation('wishlist')
  const input = useRef<HTMLInputElement>(null)
  const [rows, setRows] = useState<ReviewRow[] | null>(null)
  const [busy, setBusy] = useState<'reading' | 'adding' | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Set to today's remaining place quota when the preselection had to leave rows unticked.
  const [quota, setQuota] = useState<number | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const list = useRef<HTMLUListElement>(null)
  // Where focus goes after the control that had it unmounted: a row's first control, a named control of a row, or the heading.
  const [refocus, setRefocus] = useState<{ index: number; selector: string } | 'heading' | null>(null)
  const adding = busy === 'adding'
  // The commit has no answer yet and may or may not have landed: closing is allowed, adding again is not.
  const [slow, setSlow] = useState(false)
  const blocked = adding && !slow
  const status = useRef<HTMLParagraphElement>(null)

  // The focused Add button is disabled while adding; keep focus on the live status instead.
  useEffect(() => {
    if (adding) status.current?.focus()
  }, [adding])

  useEffect(() => {
    if (refocus === null) return
    const target =
      refocus === 'heading'
        ? heading.current
        : list.current?.querySelector<HTMLElement>(`[data-index="${refocus.index}"] ${refocus.selector}`)
    ;(target ?? heading.current)?.focus()
    setRefocus(null)
  }, [refocus])

  function skip(index: number) {
    const at = rows?.findIndex((r) => r.row.index === index) ?? -1
    const next = rows?.[at + 1] ?? rows?.[at - 1]
    setRows((c) => c?.filter((x) => x.row.index !== index) ?? null)
    setRefocus(next ? { index: next.row.index, selector: FOCUSABLE } : 'heading')
  }

  async function pick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (MAX_FILE_BYTES < file.size) {
      setError('wishlist_import_too_large')
      return
    }
    setError(null)
    setBusy('reading')
    try {
      const preview = await importPreview(tripId, file)
      const limited = applyQuota(preview.rows.map(toReviewRow), preview.place_quota_remaining)
      setRows(limited.rows)
      setQuota(limited.heldBack > 0 ? preview.place_quota_remaining : null)
    } catch (e) {
      setError(errorKey(e))
    } finally {
      setBusy(null)
    }
  }

  const update = (index: number, patch: Partial<ReviewRow>) =>
    setRows((current) => current?.map((r) => (r.row.index === index ? { ...r, ...patch } : r)) ?? null)

  function use(index: number, place: PlaceResult) {
    if (adding) return
    const candidate: ImportCandidate = {
      place_id: place.id,
      name: place.name,
      longitude: place.longitude,
      latitude: place.latitude,
      address: place.address,
    }
    setRefocus({ index, selector: 'input' })
    update(index, { candidate, selected: true, finding: false, row: { ...rows!.find((r) => r.row.index === index)!.row, status: 'matched', flag: null, distance_km: null } })
  }

  const setAll = (selected: boolean) => setRows((c) => c?.map((r) => ({ ...r, selected: selected && isLocated(r) })) ?? null)
  const chosen = (rows ?? []).filter((r) => r.selected && isLocated(r))

  async function confirm() {
    const items = chosen.map(commitItem).filter((i): i is ImportCommitItem => i !== null)
    if (items.length === 0) return
    setError(null)
    setBusy('adding')
    setSlow(false)
    try {
      const created = await commitImport(tripId, items, { slowMs: COMMIT_SLOW_MS, onSlow: () => setSlow(true) })
      onDone(created.length)
    } catch (e) {
      setError(errorKey(e))
      setSlow(false)
      setBusy(null)
      setRefocus('heading')
    }
  }

  return (
    <Sheet label={t('import.title')} dismissible={!blocked} onClose={onClose}>
      <div className="sheet__form">
        <h2 ref={heading} tabIndex={-1} className="sheet__title">{t('import.title')}</h2>
        {rows === null && (
          <>
            <p className="wishlist__meta">{t('import.help')}</p>
            <input
              ref={input}
              data-testid="wishlist-import-file"
              className="wishlist-import__file"
              type="file"
              accept=".csv,.kml"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => void pick(e)}
            />
          </>
        )}
        {busy === 'reading' && (
          <p role="status" className="wishlist__meta">
            {t('import.reading')}
          </p>
        )}
        {adding && (
          <p ref={status} role="status" tabIndex={-1} className="wishlist__meta">
            {slow ? t('import.slow') : t('import.adding')}
          </p>
        )}
        {error && (
          <p role="alert" className="wishlist__notice">
            {t(`import.errors.${error}`)}
          </p>
        )}
        {rows !== null && (
          <>
            <p className="wishlist__meta">{t('import.reviewHint')}</p>
            {quota !== null && (
              <p role="status" className="wishlist__meta">
                {t('import.quotaNote', { count: quota })}
              </p>
            )}
            {rows.length === 0 && <p className="wishlist__meta">{t('import.noRows')}</p>}
            {rows.length > 0 && (
              <div className="wishlist-import__toolbar">
                <button type="button" className="day-sheet__text-button" disabled={adding} onClick={() => setAll(true)}>
                  {t('import.selectAll')}
                </button>
                <button type="button" className="day-sheet__text-button" disabled={adding} onClick={() => setAll(false)}>
                  {t('import.selectNone')}
                </button>
              </div>
            )}
            <ul ref={list} className="wishlist-import__list">
              {rows.map((r) => {
                const { row, candidate } = r
                const located = isLocated(r)
                const status = located ? row.status : 'unmatched'
                const statusId = `wishlist-import-status-${row.index}`
                const flagId = `wishlist-import-flag-${row.index}`
                return (
                  <li
                    key={row.index}
                    className="wishlist-import__row"
                    aria-label={row.name}
                    aria-describedby={located && row.flag ? `${statusId} ${flagId}` : statusId}
                    data-index={row.index}
                    data-status={status}
                  >
                    <div className="wishlist-import__main">
                      <input
                        type="checkbox"
                        className="wishlist-import__check"
                        aria-label={t('import.select', { name: row.name })}
                        checked={r.selected}
                        disabled={!located || adding}
                        onChange={(e) => update(row.index, { selected: e.target.checked })}
                      />
                      <div className="wishlist-import__text">
                        <span className="wishlist__name">{row.name}</span>
                        <div className="wishlist__meta-row">
                          <span id={statusId} className={status === 'unmatched' ? 'wishlist__chip wishlist-import__chip--warn' : 'wishlist__chip'}>
                            {status === 'unmatched' ? t('import.statusUnmatched') : status === 'duplicate' ? t('import.statusDuplicate') : t('import.statusMatched')}
                          </span>
                        </div>
                        {located && row.flag && (
                          <span id={flagId} className="wishlist__chip wishlist-import__chip--warn" data-flag={row.flag}>
                            {row.flag === 'far'
                              ? row.distance_km == null
                                ? t('import.flagFarUnknown')
                                : t('import.flagFar', { distance: formatDistance(row.distance_km * 1000) })
                              : t('import.flagUnsure')}
                          </span>
                        )}
                        {candidate && (
                          <>
                            {candidate.name !== row.name && <span className="wishlist__meta">{candidate.name}</span>}
                            <span className="wishlist__meta">{candidate.address ?? t('import.noAddress')}</span>
                          </>
                        )}
                        {row.note && <p className="wishlist__note">{row.note}</p>}
                      </div>
                    </div>
                    {r.finding && (
                      <div className="wishlist-import__find">
                        <AddStop
                          near={near}
                          bbox={bbox}
                          initialText={row.name}
                          autoFocus
                          label={t('import.findFor', { name: row.name })}
                          resultLabel={(name) => t('import.findResult', { name })}
                          onPick={(place) => use(row.index, place)}
                        />
                        <div>
                          <button type="button" className="day-sheet__text-button" disabled={adding}
                            onClick={() => {
                              update(row.index, { finding: false })
                              setRefocus({ index: row.index, selector: '[data-action="find"]' })
                            }}>
                            {t('import.closeFind')}
                          </button>
                        </div>
                      </div>
                    )}
                    {!r.finding && located && row.status === 'duplicate' && (
                      <div className="wishlist-import__row-actions">
                        <button type="button" className="day-sheet__text-button" disabled={adding} onClick={() => skip(row.index)}>
                          {t('import.skip')}
                        </button>
                      </div>
                    )}
                    {!r.finding && !located && (
                      <div className="wishlist-import__row-actions">
                        <button type="button" className="day-sheet__text-button" data-action="find"
                          disabled={adding}
                          onClick={() => update(row.index, { finding: true })}>
                          {t('import.find')}
                        </button>
                        <button
                          type="button"
                          className="day-sheet__text-button"
                          disabled={adding}
                          onClick={() => skip(row.index)}
                        >
                          {t('import.skip')}
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}
        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" disabled={blocked} onClick={onClose}>
            {t('import.cancel')}
          </button>
          {rows !== null ? (
            <button type="button" className="sheet__button" disabled={chosen.length === 0 || busy === 'adding'} onClick={() => void confirm()}>
              {busy === 'adding' ? t('import.adding') : t('import.confirm', { count: chosen.length })}
            </button>
          ) : (
            <button type="button" className="sheet__button" disabled={busy === 'reading'} onClick={() => input.current?.click()}>
              {t('import.choose')}
            </button>
          )}
        </div>
      </div>
    </Sheet>
  )
}
