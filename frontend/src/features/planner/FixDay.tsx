import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText } from '../../shared/api/errorText'
import { i18n } from '../../shared/i18n'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { aiSettingsQuery } from '../settings/ai/api'
import { createReflow, discardRun, type PlannerRun, runsQuery } from './api'
import { ProposalView } from './ProposalView'
import { RunError } from './RunError'
import { RunProgress } from './RunProgress'
import './planner.css'

function startError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'AI_KEY_REQUIRED') return i18n.t('planner:start.keyRequired')
    if (err.code === 'AI_DAILY_LIMIT') return i18n.t('planner:start.dailyLimit')
    return apiErrorText(err)
  }
  return i18n.t('planner:start.fixFailed')
}

/**
 * "Fix this day": asks the AI to rework one day so its times add up, then reviews the proposal
 * with the same apply/discard UI as drafts. Editors only; needs a connection and a valid AI key.
 */
export function FixDay({ tripId, dayId, role }: { tripId: string; dayId: string; role: 'owner' | 'editor' | 'viewer' }) {
  const { t } = useTranslation('planner')
  const client = useQueryClient()
  const online = useOnlineStatus()
  const editor = role !== 'viewer'
  const ai = useQuery({ ...aiSettingsQuery, enabled: online && editor })
  const runs = useQuery({ ...runsQuery(tripId), enabled: online && editor })
  const active = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const keyOk = active?.status === 'valid'

  const start = useMutation({
    mutationFn: () => createReflow(tripId, dayId),
    onSuccess: (run) => {
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) => [run, ...(all ?? [])])
      void client.invalidateQueries({ queryKey: runsQuery(tripId).queryKey })
    },
  })

  // Dismissing a failure discards the run on the server, so it is gone on every device.
  const dismiss = useMutation({
    mutationFn: (id: string) => discardRun(tripId, id),
    onSuccess: (run) => {
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) => (all ?? []).map((r) => (r.id === run.id ? run : r)))
      void client.invalidateQueries({ queryKey: runsQuery(tripId).queryKey })
    },
  })

  if (!editor || (online && !keyOk)) return null

  // The newest reflow run for this day that is not finished with: running, waiting for a decision,
  // or failed and not yet dismissed. Finished runs (discarded, applied) are dropped before picking
  // the newest, so a dismissed newer failure cannot hide an older proposal.
  const current = (runs.data ?? [])
    .filter((r) => r.kind === 'reflow' && r.day_id === dayId && r.status !== 'discarded' && r.status !== 'applied')
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]

  if (current?.status === 'running') return <RunProgress prompt="" label={t('progress.fixing')} />
  if (current?.status === 'proposed' && current.proposal) {
    return <ProposalView tripId={tripId} run={current} canEdit />
  }
  return (
    <div className="fix-day">
      <button
        type="button"
        className="planner__button"
        disabled={!online || start.isPending}
        onClick={() => start.mutate()}
      >
        {t('fix.button')}
      </button>
      {!online && <p className="planner__hint">{t('fix.needsConnection')}</p>}
      {current?.status === 'failed' && (
        <div className="fix-day__failed">
          <RunError error={current.error} code={current.error_code} fallback={t('fix.failed')} />
          <button type="button" className="planner__button" disabled={dismiss.isPending}
            onClick={() => dismiss.mutate(current.id)}>
            {t('fix.dismiss')}
          </button>
          {dismiss.isError && (
            <p role="alert" className="planner__error">
              {t('fix.dismissFailed')}
            </p>
          )}
        </div>
      )}
      {start.isError && (
        <p role="alert" className="planner__error">
          {startError(start.error)}
        </p>
      )}
    </div>
  )
}
