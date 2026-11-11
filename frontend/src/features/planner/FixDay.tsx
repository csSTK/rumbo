import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText } from '../../shared/api/errorText'
import { i18n } from '../../shared/i18n'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { aiSettingsQuery } from '../settings/ai/api'
import { createReflow, type PlannerRun, runsQuery } from './api'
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
 * Failed runs do not say which day they were for (only proposals carry `day_id`), so the day of
 * each run started here is remembered per trip in localStorage, together with the failures the
 * user dismissed (the discard endpoint refuses failed runs). Storage may be unavailable.
 */
interface FixMemory {
  days: Record<string, string>
  dismissed: string[]
}

const memoryKey = (tripId: string) => `rumbo:fix-day:${tripId}`

function readMemory(tripId: string): FixMemory {
  try {
    const raw: Partial<FixMemory> = JSON.parse(localStorage.getItem(memoryKey(tripId)) ?? '{}')
    return { days: raw.days ?? {}, dismissed: raw.dismissed ?? [] }
  } catch {
    return { days: {}, dismissed: [] }
  }
}

function writeMemory(tripId: string, update: (m: FixMemory) => FixMemory) {
  try {
    localStorage.setItem(memoryKey(tripId), JSON.stringify(update(readMemory(tripId))))
  } catch {
    // Not persisted; the failure then only shows until the next reload.
  }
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
  const [startedId, setStartedId] = useState<string | null>(null)
  const [memory, setMemory] = useState(() => readMemory(tripId))
  const active = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const keyOk = active?.status === 'valid'

  const start = useMutation({
    mutationFn: () => createReflow(tripId, dayId),
    onSuccess: (run) => {
      setStartedId(run.id)
      writeMemory(tripId, (m) => ({ ...m, days: { ...m.days, [run.id]: dayId } }))
      setMemory(readMemory(tripId))
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) => [run, ...(all ?? [])])
      void client.invalidateQueries({ queryKey: runsQuery(tripId).queryKey })
    },
  })

  if (!editor || (online && !keyOk)) return null

  // The newest reflow run for this day that is not finished with: running, waiting for a decision,
  // or failed and not dismissed. A run belongs to the day it proposes for, or was started for here.
  const forThisDay = (r: PlannerRun) =>
    r.kind === 'reflow' && (r.id === startedId || r.proposal?.day_id === dayId || memory.days[r.id] === dayId)
  const latest = (runs.data ?? [])
    .filter(forThisDay)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
  const current =
    latest && latest.status !== 'discarded' && latest.status !== 'applied' && !memory.dismissed.includes(latest.id)
      ? latest
      : undefined

  const dismiss = (id: string) => {
    writeMemory(tripId, (m) => ({ ...m, dismissed: [...m.dismissed, id] }))
    setMemory(readMemory(tripId))
  }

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
          <button type="button" className="planner__button" onClick={() => dismiss(current.id)}>
            {t('fix.dismiss')}
          </button>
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
