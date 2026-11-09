import type { ProposalOp, ProposalStatus } from './api'

export type CardState = ProposalStatus | 'stale'

const DONE_LABEL: Record<Exclude<CardState, 'pending'>, string> = {
  confirmed: 'Applied',
  rejected: 'Rejected',
  stale: 'No longer applies',
}

/** The assistant's proposed itinerary changes. Nothing is saved until the user confirms. */
export function ProposalCard({
  summary,
  ops,
  state,
  canConfirm,
  busy,
  error,
  onConfirm,
  onReject,
}: {
  summary: string
  ops: ProposalOp[]
  state: CardState
  canConfirm: boolean
  busy: boolean
  error: string | null
  onConfirm: () => void
  onReject: () => void
}) {
  return (
    <div role="group" aria-label="Proposed changes" className="proposal">
      <p className="proposal__summary">{summary}</p>
      <ul className="proposal__ops">
        {ops.map((op, i) => (
          <li key={i}>{op.label}</li>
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
              Confirm
            </button>
            <button type="button" className="chat__button" disabled={busy} onClick={onReject}>
              Reject
            </button>
          </div>
        )
      ) : (
        <p className="proposal__state">{DONE_LABEL[state]}</p>
      )}
    </div>
  )
}
