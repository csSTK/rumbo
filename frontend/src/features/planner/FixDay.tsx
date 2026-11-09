import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { ApiError } from '../../shared/api/apiFetch'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { aiSettingsQuery } from '../settings/ai/api'
import { createReflow, type PlannerRun, runsQuery } from './api'
import { ProposalView } from './ProposalView'
import { RunProgress } from './RunProgress'
import './planner.css'

function startError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'AI_KEY_REQUIRED') return 'Add your API key in settings.'
    if (err.code === 'AI_DAILY_LIMIT') return 'Daily AI limit reached.'
    return err.message
  }
  return 'Could not start the fix.'
}

/**
 * "Fix this day": asks the AI to rework one day so its times add up, then reviews the proposal
 * with the same apply/discard UI as drafts. Editors only; needs a connection and a valid AI key.
 */
export function FixDay({ tripId, dayId, role }: { tripId: string; dayId: string; role: 'owner' | 'editor' | 'viewer' }) {
  const client = useQueryClient()
  const online = useOnlineStatus()
  const editor = role !== 'viewer'
  const ai = useQuery({ ...aiSettingsQuery, enabled: online && editor })
  const runs = useQuery({ ...runsQuery(tripId), enabled: online && editor })
  const [startedId, setStartedId] = useState<string | null>(null)
  const active = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const keyOk = active?.status === 'valid'

  const start = useMutation({
    mutationFn: () => createReflow(tripId, dayId),
    onSuccess: (run) => {
      setStartedId(run.id)
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) => [run, ...(all ?? [])])
      void client.invalidateQueries({ queryKey: runsQuery(tripId).queryKey })
    },
  })

  if (!editor || (online && !keyOk)) return null

  // The run started here, or a proposal for this day that is still waiting for a decision.
  const current = (runs.data ?? [])
    .filter(
      (r) =>
        r.kind === 'reflow' &&
        r.status !== 'discarded' &&
        r.status !== 'applied' &&
        (r.id === startedId || (r.status === 'proposed' && r.proposal?.day_id === dayId)),
    )
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]

  if (current?.status === 'running') return <RunProgress prompt="" label="Fixing this day" />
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
        Fix this day
      </button>
      {!online && <p className="planner__hint">Fixing a day needs a connection.</p>}
      {current?.status === 'failed' && (
        <p role="alert" className="planner__error">
          {current.error ?? 'The fix failed.'}
        </p>
      )}
      {start.isError && (
        <p role="alert" className="planner__error">
          {startError(start.error)}
        </p>
      )}
    </div>
  )
}
