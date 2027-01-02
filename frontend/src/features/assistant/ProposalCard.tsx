import type { TFunction } from 'i18next'
import { createContext, type ReactNode, useContext, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { useIssueText } from '../trips/day/issueText'
import { formatDuration } from '../trips/day/stats'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { syncEngine } from '../../shared/offline/instance'
import { describeLoss, isEmptyDay, UNKNOWN_CONTENT, useDayContent } from '../trips/day/dayContent'
import { canEditTrip, useDays, useStays, useTrip } from '../trips/hooks'
import { memberNameById } from '../trips/members/memberName'
import { useMyId } from '../bookings/mine'
import { useStoredMembers } from '../trips/members/storedMembers'
import type { PreviewWarning, ProposalApplied, ProposalOp, ProposalPreview, ProposalStatus } from './api'
import { runUndo, useUndoState } from './undo'
import { useProposalPreview } from './useProposalPreview'

/** ISO date `days` after `iso` (UTC arithmetic, so no DST drift). */
function plusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

interface ShareParam {
  user_id: string
  /** The display name stored with the proposal; absent for members without one and for ids resolved on the device. */
  name?: string
  amount?: string
  weight?: number
}
interface ItemParam {
  title: string
  quantity?: number
}

export type CardState = ProposalStatus | 'stale'

/** The title a proposal card shows: the model's summary, else the text for the server's title code. */
export function proposalTitle(
  t: TFunction<'assistant'>,
  p: { summary: string; summaryCode?: string | null; summaryParams?: Record<string, string | number | boolean> | null },
): string {
  return p.summary || (p.summaryCode ? t(`proposal.summary.${p.summaryCode}`, { ...p.summaryParams }) : '')
}

/** The shrink op a move or removal belongs to (`params.shrink_op`), if that op is on the card. */
function shrinkOf(ops: ProposalOp[], op: ProposalOp): number | undefined {
  const i = op.params?.shrink_op
  return typeof i === 'number' && ops[i]?.code === 'set_stay_nights_shrinks' ? i : undefined
}

/** The add_stay ops a transport op names (`params.stay_ops`) that are on the card. */
function stayOpsOf(ops: ProposalOp[], op: ProposalOp): number[] {
  const list = op.params?.stay_ops
  return Array.isArray(list) ? list.filter((i): i is number => typeof i === 'number' && ops[i]?.code === 'add_stay') : []
}

/** How much of the removed days' content leaves with the moved stops: the stops and my private notes on them. */
async function readMoved(tripId: string, dayIds: string[], stopIds: string[]) {
  const gone = new Set(dayIds)
  const stops = (await db.stops.bulkGet(stopIds)).filter((s) => s && !s.deleted_at && gone.has(s.day_id as string))
  const ids = new Set(stops.map((s) => s!.id))
  const notes = await db.private_notes.where('trip_id').equals(tripId).toArray()
  return { stops: ids.size, privateNotes: notes.filter((n) => !n.deleted_at && ids.has(n.stop_id as string)).length }
}

/**
 * What the last days of a shrinking stay take with them (notes, photos, tracks...), like the Fewer nights dialog.
 * `movedIds` are the stops the card moves off those days: they are not lost.
 */
function ShrinkLoss({ tripId, stayId, old, next, movedIds }: { tripId: string; stayId: string; old: number; next: number; movedIds: string[] }) {
  const { t } = useTranslation('day')
  const { t: tAssistant } = useTranslation('assistant')
  const { formatList } = useFormatters()
  const stays = useStays(tripId)
  const stay = stays?.find((s) => s.id === stayId)
  // Like the server: the live days beyond the new nights go (also when the nights count goes up).
  const gone = stay ? stay.days.slice(next) : []
  const goneIds = gone.map((d) => d.id)
  const all = useDayContent(tripId, goneIds)
  const moved = useLive(() => readMoved(tripId, goneIds, movedIds), [tripId, goneIds.join(), movedIds.join()])
  const content = all &&
    moved && { ...all, stops: Math.max(0, all.stops - moved.stops), privateNotes: Math.max(0, all.privateNotes - moved.privateNotes) }
  // Not resolved yet: "checking"; stay row unknown locally: "can't be checked" (never "empty").
  const count = Math.max(1, old - next)
  const checking = { ...UNKNOWN_CONTENT, complete: undefined }
  // Without the stay list there are no days to read yet: never let the empty read of [] say "empty".
  const text = !stays
    ? describeLoss(t, formatList, checking, count)
    : !stay
      ? describeLoss(t, formatList, UNKNOWN_CONTENT, count)
      : content && movedIds.length > 0 && content.complete && isEmptyDay(content)
        ? tAssistant('proposal.moves.nothingElse', { count: gone.length })
        : describeLoss(t, formatList, content ?? checking, gone.length)
  return (
    <span className="proposal__hint" role="status">
      {text}
    </span>
  )
}

/** False while the chat is closed but still mounted: its cards publish no map preview. */
export const PreviewGate = createContext(true)

/** The assistant's proposed itinerary changes. Nothing is saved until the user confirms. */
export function ProposalCard({
  messageId,
  summary,
  summaryCode,
  summaryParams,
  ops,
  tripId,
  state,
  applied,
  canConfirm,
  busy,
  error,
  onConfirm,
  onReject,
}: {
  /** The chat message of the proposal: with it, the card previews the ticked ops on the map. */
  messageId?: string
  summary: string
  /** Title code for proposals the server built itself (used when `summary` is empty). */
  summaryCode?: string | null
  summaryParams?: Record<string, string | number | boolean> | null
  ops: ProposalOp[]
  /** The trip, to name the new end date when stays append days (local store). */
  tripId?: string
  state: CardState
  /** What the confirm applied (which ops, the undo plan); set once the proposal is confirmed. */
  applied?: ProposalApplied | null
  canConfirm: boolean
  busy: boolean
  error: string | null
  /** `opIndexes` is set when only some of the ops are ticked. */
  onConfirm: (opIndexes?: number[]) => void
  onReject: () => void
}) {
  const { t, i18n } = useTranslation('assistant')
  const { formatDate, formatTime, formatCurrency } = useFormatters()
  const { data: trip } = useTrip(tripId ?? '')
  const days = useDays(tripId ?? '')
  const issueText = useIssueText()
  // From the device (kept by the trip shell), so the names also resolve offline.
  const members = useStoredMembers(tripId ?? '')
  const meId = useMyId()
  /**
   * A person by user id from the trip members (also offline), else the name stored with the proposal (older ones), else 'Someone'.
   * `payer`: the name goes inside "paid by ...", where me and an unknown person need their own word forms.
   */
  const person = (id: unknown, stored: unknown, role: 'share' | 'payer' = 'share') => {
    if (role === 'payer' && meId && id === meId) return t('proposal.detail.payerYou')
    const resolved = typeof id === 'string' ? memberNameById(members, id, meId) : null
    // Older proposals stored the English word 'Member' for people without a display name.
    const kept = typeof stored === 'string' && stored && stored !== 'Member' ? stored : null
    return resolved ?? kept ?? t(role === 'payer' ? 'proposal.detail.payerSomeone' : 'proposal.detail.someone')
  }
  const root = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined') // without observer support (tests) every card counts as in view
  const [off, setOff] = useState<ReadonlySet<number>>(new Set())
  const editable = state === 'pending' && canConfirm
  // An unticked stay change takes its moves along: the server refuses a move without its shrink.
  const ticked = (i: number) => {
    const parent = shrinkOf(ops, ops[i])
    return !off.has(i) && (parent === undefined || !off.has(parent)) && !staysOff(i)
  }
  // A transport without one of its stays would be refused: it is unticked with them.
  const staysOff = (i: number) => stayOpsOf(ops, ops[i]).some((s) => off.has(s))
  const selected = ops.map((_, i) => i).filter(ticked)
  const movesOf = (i: number) => ops.map((_, j) => j).filter((j) => shrinkOf(ops, ops[j]) === i)
  const hintId = useId()
  const online = useOnlineStatus()
  const undo = useUndoState(state === 'confirmed' ? messageId : undefined, applied)
  const canEdit = canEditTrip(trip)
  const [undoBusy, setUndoBusy] = useState(false)
  const [undoNote, setUndoNote] = useState<'cant' | 'failed' | null>(null)
  const undoStatus = useRef<HTMLParagraphElement>(null)
  const focusStatus = useRef(false)
  const notApplied = (i: number) => state === 'confirmed' && !!applied && applied.op_indexes.length < ops.length && !applied.op_indexes.includes(i)
  // An unapplied move or removal under an applied stay change: the stop went with its day.
  const removedWithDay = (op: ProposalOp) => {
    const parent = shrinkOf(ops, op)
    return parent !== undefined && !!applied?.op_indexes.includes(parent)
  }
  const undoNow = async () => {
    if (!messageId) return
    setUndoBusy(true)
    setUndoNote(null)
    focusStatus.current = true
    try {
      if (await runUndo(db, messageId, applied)) {
        if (online) await syncEngine.syncNow().catch(() => undefined)
      } else setUndoNote('cant')
    } catch {
      setUndoNote('failed')
    } finally {
      setUndoBusy(false)
    }
  }
  // The clicked Undo button unmounts: its result text takes the focus.
  useEffect(() => {
    if (!focusStatus.current || undoBusy || (undo.state !== 'undone' && !undoNote)) return
    undoStatus.current?.focus()
    // The pressed button may take the focus back while it unmounts: once more after that settled.
    const timer = setTimeout(() => {
      focusStatus.current = false
      undoStatus.current?.focus()
    }, 0)
    return () => clearTimeout(timer)
  }, [undo.state, undoNote, undoBusy])
  const undoText = undoBusy
    ? t('proposal.undoing')
    : undoNote
      ? t(undoNote === 'cant' ? 'proposal.undoCant' : 'proposal.undoFailed')
      : undo.state === 'undone'
        ? t(undo.pending ? (online ? 'proposal.undoneSyncing' : 'proposal.undoneOffline') : 'proposal.undone')
        : undo.state === 'refused'
          ? t(undo.cause === 'not_found' ? 'proposal.undoRefusedNotFound' : undo.cause === 'forbidden' ? 'proposal.undoRefusedForbidden' : 'proposal.undoRefused')
          : ''
  const gate = useContext(PreviewGate)
  const { preview, updating } = useProposalPreview(messageId, selected, state === 'pending' && visible && gate)
  // The preview belongs to the card in view: one that scrolled out of the list gives the map back.
  useEffect(() => {
    const el = root.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => setVisible(entries[entries.length - 1].isIntersecting))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const toggle = (i: number) =>
    setOff((prev) => {
      const next = new Set(prev)
      if (!next.delete(i)) next.add(i)
      return next
    })
  const warnings = (label: string, list: PreviewWarning[]) =>
    list.length > 0 && (
      <>
        <p className="proposal__warn-label">{label}</p>
        <ul className="proposal__warnings">
          {list.map((w, i) => (
            <li key={`${w.code}-${i}`}>{issueText(w)}</li>
          ))}
        </ul>
      </>
    )
  const summaryBlock = (p: ProposalPreview | null) => (
    <div
      className={p && (p.days.length > 0 || p.unsimulated_op_indexes.length > 0) ? 'proposal__preview proposal__preview--filled' : 'proposal__preview'}
      role="status"
      aria-label={t('preview.label')} aria-busy={updating} data-updating={updating || undefined}>
      {p?.days.map((d) => (
        <div key={d.day_id} className="proposal__day">
          <p className="proposal__day-line">
            <span className="proposal__day-name">{t('preview.day', { n: d.day_number })}</span>
            <span>{t('preview.stops', { count: d.stops_after, before: d.stops_before, after: d.stops_after })}</span>
            {/* Unchanged time is left out: the line only names what the proposal changes. */}
            {p.mode && d.minutes_before !== null && d.minutes_after !== null && d.minutes_before !== d.minutes_after && (
              <span>
                {t(`preview.time.${p.mode}`, {
                  before: formatDuration(d.minutes_before * 60),
                  after: formatDuration(d.minutes_after * 60),
                })}
              </span>
            )}
          </p>
          {warnings(t('preview.warningsAdded'), d.warnings_added)}
          {warnings(t('preview.warningsCleared'), d.warnings_cleared)}
        </div>
      ))}
      {p && p.unsimulated_op_indexes.length > 0 && (
        <p className="proposal__hint">{t('preview.unsimulated', { count: p.unsimulated_op_indexes.length })}</p>
      )}
    </div>
  )
  // The trip's end today: start date + live days. Once confirmed the local days already hold the appended ones.
  const currentEnd = state === 'pending' && trip?.start_date && days?.length ? plusDays(trip.start_date, days.length - 1) : null
  const text = (op: ProposalOp) => {
    if (!op.code) return op.label
    const params = { ...op.params }
    if (typeof params.date === 'string') params.date = formatDate(params.date)
    let code = op.code
    // Moves listed below the stay change: "their stops are removed" would not be true.
    if (code === 'set_stay_nights_shrinks' && movesOf(ops.indexOf(op)).length > 0) code = 'set_stay_nights_shrinks_moves'
    if (code === 'add_stay') {
      // Plural by nights; the card wording for days appended is a separate hint.
      params.count = Number(params.nights)
    } else if (code === 'add_expense' || code === 'add_expense_split') {
      params.payer = person(params.payer_id, params.payer, 'payer')
    } else if (code === 'add_transport') {
      const depart = String(params.departs ?? '')
      const arrive = String(params.arrives ?? '')
      const zone = (key: string) => (typeof params[key] === 'string' ? (params[key] as string) : null)
      params.date = depart ? formatDate(depart.slice(0, 10)) : ''
      params.dep = typeof params.starts_at === 'string' ? formatTime(params.starts_at, zone('from_zone')) : depart.slice(11)
      const arr = typeof params.ends_at === 'string' ? formatTime(params.ends_at, zone('to_zone')) : arrive.slice(11)
      // An arrival on a later local date than the departure is the next day (+1).
      params.arr = arrive.slice(0, 10) > depart.slice(0, 10) ? `${arr} (+1)` : arr
      params.mode = t(`proposal.mode.${String(params.mode)}`, { defaultValue: String(params.mode) })
    }
    const key = `proposal.op.${code}`
    // A code without catalog text yet shows the server label instead of the raw key.
    if (!i18n.exists(key, { ns: 'assistant', count: params.count as number | undefined })) return op.label
    return t(key, params)
  }
  const hint = (op: ProposalOp, index: number) => {
    const appended = Number(op.params?.appended)
    if (op.code !== 'add_stay' || !(appended > 0)) return null
    // The dry run is sequential: `appended` is what this op adds on top of the earlier ones.
    const total = ops.slice(0, index + 1).reduce((sum, o) => sum + (o.code === 'add_stay' ? Number(o.params?.appended) || 0 : 0), 0)
    if (!currentEnd) return t('proposal.op.add_stay_appends', { count: appended })
    return t('proposal.op.add_stay_appends_ends', { count: appended, date: formatDate(plusDays(currentEnd, total)) })
  }
  /** What the confirm writes beyond the one-line text: who shares an expense, its day and note, every packing item. */
  const details = (op: ProposalOp) => {
    const params = (op.params ?? {}) as Record<string, unknown>
    const currency = String(params.currency ?? '')
    const shares = (Array.isArray(params.shares) ? (params.shares as ShareParam[]) : []).map((s) => ({ ...s, name: person(s.user_id, s.name) }))
    const items = Array.isArray(params.items) ? (params.items as ItemParam[]) : []
    const lines: string[] = []
    if (typeof params.day === 'number') lines.push(t('proposal.detail.day', { n: params.day }))
    if (typeof params.note === 'string' && params.note) lines.push(t('proposal.detail.note', { note: params.note }))
    return (
      <>
        {(lines.length > 0 || shares.length > 0) && (
          <ul className="proposal__detail" role="list">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
            {shares.length > 0 && (
              <li>
                {t('proposal.detail.sharesLabel')}
                <ul role="list">
                  {shares.map((s) => (
                    <li key={s.user_id}>
                      {s.amount !== undefined
                        ? t('proposal.detail.shareAmount', { name: s.name, amount: formatCurrency(Number(s.amount), currency) })
                        : s.weight !== undefined
                          ? t('proposal.detail.shareWeight', { name: s.name, weight: s.weight })
                          : t('proposal.detail.shareEqual', { name: s.name })}
                    </li>
                  ))}
                </ul>
              </li>
            )}
          </ul>
        )}
        {items.length > 0 && (
          <details className="proposal__more">
            <summary>{t('proposal.detail.allItems', { count: items.length })}</summary>
            <ul className="proposal__detail" role="list">
              {items.map((item, i) => (
                <li key={i}>{item.quantity && item.quantity > 1 ? t('proposal.detail.item', { title: item.title, quantity: item.quantity }) : item.title}</li>
              ))}
            </ul>
          </details>
        )}
      </>
    )
  }
  const estimated = (op: ProposalOp) => op.code === 'add_transport' && op.params?.estimated === true
  const item = (op: ProposalOp, i: number): ReactNode => {
    const parent = shrinkOf(ops, op)
    const locked = (parent !== undefined && off.has(parent)) || staysOff(i)
    // Unticked under a ticked stay change: the stop goes with its day.
    const dropped = editable && parent !== undefined && !locked && off.has(i)
    const moves = movesOf(i)
    const droppedId = `${hintId}-${i}`
    return (
      <li key={i}>
        {editable ? (
          <label className="proposal__op">
            <input
              type="checkbox"
              className="proposal__check"
              checked={ticked(i)}
              disabled={busy || locked}
              aria-describedby={dropped || staysOff(i) ? droppedId : undefined}
              onChange={() => toggle(i)}
            />
            <span>{text(op)}</span>
          </label>
        ) : (
          text(op)
        )}
        {editable && staysOff(i) && (
          <span id={droppedId} className="proposal__hint">
            {t('proposal.needsStay')}
          </span>
        )}
        {dropped && (
          <span id={droppedId} className="proposal__hint">
            {t('proposal.moves.removed')}
          </span>
        )}
        {details(op)}
        {moves.length > 0 && (
          <ul className="proposal__moves" role="list" aria-label={t('proposal.moves.label')}>
            {moves.map((j) => item(ops[j], j))}
          </ul>
        )}
        {state === 'pending' && ticked(i) && tripId && op.code === 'set_stay_nights_shrinks' && typeof op.stay_id === 'string' && (
          <ShrinkLoss
            tripId={tripId}
            stayId={op.stay_id}
            old={Number(op.params?.old)}
            next={Number(op.params?.new)}
            movedIds={moves.filter((j) => ops[j].op === 'move_stop' && ticked(j)).flatMap((j) => ops[j].stop_id ?? [])}
          />
        )}
        {hint(op, i) && <span className="proposal__hint">{hint(op, i)}</span>}
        {notApplied(i) && (
          <>
            {' '}
            <span className="proposal__badge">{t(removedWithDay(op) ? 'proposal.removedWithDay' : 'proposal.notApplied')}</span>
          </>
        )}
        {estimated(op) && (
          <>
            {' '}
            <span className="proposal__badge">{t('proposal.estimated')}</span>
          </>
        )}
      </li>
    )
  }
  return (
    <div ref={root} role="group" aria-label={t('proposal.label')} className="proposal">
      <p className="proposal__summary">
        {proposalTitle(t, { summary, summaryCode, summaryParams })}
      </p>
      <ul className="proposal__ops" role="list">
        {ops.map((op, i) => (shrinkOf(ops, op) === undefined ? item(op, i) : null))}
      </ul>
      {/* Mounted empty as soon as the card can preview, so screen readers announce what gets filled in. */}
      {state === 'pending' && messageId && visible && summaryBlock(preview)}
      {error && (
        <p role="alert" className="chat__error">
          {error}
        </p>
      )}
      {editable && selected.length === 0 && (
        <p id={hintId} className="proposal__hint">
          {t('proposal.selectOne')}
        </p>
      )}
      {state === 'pending' ? (
        canConfirm && (
          <div className="proposal__actions">
            <button
              type="button"
              className="chat__button chat__button--primary"
              disabled={busy || selected.length === 0}
              aria-describedby={selected.length === 0 ? hintId : undefined}
              onClick={() => onConfirm(selected.length === ops.length ? undefined : selected)}
            >
              {t('proposal.confirm')}
            </button>
            <button type="button" className="chat__button" disabled={busy} onClick={onReject}>
              {t('proposal.reject')}
            </button>
          </div>
        )
      ) : (
        <>
          <p className="proposal__state">{t(`proposal.${state}`)}</p>
          {(undo.state === 'available' || (undo.state === 'refused' && undo.canRetry && canEdit)) && (
            <div className="proposal__actions">
              <button type="button" className="chat__button" disabled={undoBusy} aria-busy={undoBusy} onClick={() => void undoNow()}>
                {t('proposal.undo')}
              </button>
            </div>
          )}
          {state === 'confirmed' && (
            <p ref={undoStatus} role="status" tabIndex={-1} className="proposal__state">
              {undoText}
            </p>
          )}
        </>
      )}
    </div>
  )
}
