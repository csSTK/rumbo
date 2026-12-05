import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { useDays, useTrip } from '../trips/hooks'
import type { ProposalOp, ProposalStatus } from './api'

/** ISO date `days` after `iso` (UTC arithmetic, so no DST drift). */
function plusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export type CardState = ProposalStatus | 'stale'

/** The title a proposal card shows: the model's summary, else the text for the server's title code. */
export function proposalTitle(
  t: TFunction<'assistant'>,
  p: { summary: string; summaryCode?: string | null; summaryParams?: Record<string, string | number | boolean> | null },
): string {
  return p.summary || (p.summaryCode ? t(`proposal.summary.${p.summaryCode}`, { ...p.summaryParams }) : '')
}

/** The assistant's proposed itinerary changes. Nothing is saved until the user confirms. */
export function ProposalCard({
  summary,
  summaryCode,
  summaryParams,
  ops,
  tripId,
  state,
  canConfirm,
  busy,
  error,
  onConfirm,
  onReject,
}: {
  summary: string
  /** Title code for proposals the server built itself (used when `summary` is empty). */
  summaryCode?: string | null
  summaryParams?: Record<string, string | number | boolean> | null
  ops: ProposalOp[]
  /** The trip, to name the new end date when stays append days (local store). */
  tripId?: string
  state: CardState
  canConfirm: boolean
  busy: boolean
  error: string | null
  onConfirm: () => void
  onReject: () => void
}) {
  const { t, i18n } = useTranslation('assistant')
  const { formatDate, formatTime } = useFormatters()
  const { data: trip } = useTrip(tripId ?? '')
  const days = useDays(tripId ?? '')
  // The trip's end today: start date + live days. Once confirmed the local days already hold the appended ones.
  const currentEnd = state === 'pending' && trip?.start_date && days?.length ? plusDays(trip.start_date, days.length - 1) : null
  const text = (op: ProposalOp) => {
    if (!op.code) return op.label
    const params = { ...op.params }
    if (typeof params.date === 'string') params.date = formatDate(params.date)
    const code = op.code
    if (code === 'add_stay') {
      // Plural by nights; the card wording for days appended is a separate hint.
      params.count = Number(params.nights)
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
  const estimated = (op: ProposalOp) => op.code === 'add_transport' && op.params?.estimated === true
  return (
    <div role="group" aria-label={t('proposal.label')} className="proposal">
      <p className="proposal__summary">
        {proposalTitle(t, { summary, summaryCode, summaryParams })}
      </p>
      <ul className="proposal__ops">
        {ops.map((op, i) => (
          <li key={i}>
            {text(op)}
            {hint(op, i) && <span className="proposal__hint">{hint(op, i)}</span>}
            {estimated(op) && (
              <>
                {' '}
                <span className="proposal__badge">{t('proposal.estimated')}</span>
              </>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="chat__error">
          {error}
        </p>
      )}
      {state === 'pending' ? (
        canConfirm && (
          <div className="proposal__actions">
            <button type="button" className="chat__button chat__button--primary" disabled={busy} onClick={onConfirm}>
              {t('proposal.confirm')}
            </button>
            <button type="button" className="chat__button" disabled={busy} onClick={onReject}>
              {t('proposal.reject')}
            </button>
          </div>
        )
      ) : (
        <p className="proposal__state">{t(`proposal.${state}`)}</p>
      )}
    </div>
  )
}
