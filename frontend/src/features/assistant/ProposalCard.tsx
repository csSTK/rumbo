import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import type { ProposalOp, ProposalStatus } from './api'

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
  state: CardState
  canConfirm: boolean
  busy: boolean
  error: string | null
  onConfirm: () => void
  onReject: () => void
}) {
  const { t, i18n } = useTranslation('assistant')
  const { formatDate } = useFormatters()
  const text = (op: ProposalOp) => {
    if (!op.code) return op.label
    const params = { ...op.params }
    if (typeof params.date === 'string') params.date = formatDate(params.date)
    const key = `proposal.op.${op.code}`
    // A code without catalog text yet shows the server label instead of the raw key.
    if (!i18n.exists(key, { ns: 'assistant' })) return op.label
    return t(key, params)
  }
  return (
    <div role="group" aria-label={t('proposal.label')} className="proposal">
      <p className="proposal__summary">
        {proposalTitle(t, { summary, summaryCode, summaryParams })}
      </p>
      <ul className="proposal__ops">
        {ops.map((op, i) => (
          <li key={i}>{text(op)}</li>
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
