import { placeNameOfRow } from "../../shared/places/placeName";
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText } from '../../shared/api/errorText'
import { useFormatters } from '../../shared/i18n'
import { syncEngine } from '../../shared/offline/instance'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { useIssueText } from '../trips/day/issueText'
import { feasibilityQuery, scheduleKeys, STOP_KIND_LABEL, type StopKind } from '../trips/api'
import { PlaceCheck } from './PlaceCheck'
import { applyRun, discardRun, type DraftIssue, type PlannerRun, runsQuery } from './api'

function Issues({ issues }: { issues: DraftIssue[] }) {
  const { t } = useTranslation('planner')
  const issueText = useIssueText()
  if (issues.length === 0) return null
  return (
    <ul className="planner__issues">
      {issues.map((issue, i) => (
        <li key={i} className="planner__issue" data-severity={issue.severity}>
          <span className="visually-hidden">{issue.severity === 'error' ? t('proposal.problem') : t('proposal.warning')}</span>
          {issueText(issue)}
        </li>
      ))}
    </ul>
  )
}

/**
 * Reflow only: the day's live stops that no proposed stop keeps (applying deletes them), by the
 * names this device has stored. Empty while the day is not loaded or when everything is kept.
 */
function useRemovedStops(run: PlannerRun): string[] {
  const dayId = run.kind === 'reflow' ? run.proposal?.day_id : undefined
  const kept = new Set((run.proposal?.days[0]?.stops ?? []).map((s) => s.kept_stop_id).filter(Boolean))
  const keptKey = [...kept].join(',')
  return (
    useLive(async () => {
      if (!dayId) return []
      const stops = (await db.stops.where('day_id').equals(dayId).toArray())
        .filter((s) => !s.deleted_at && !kept.has(s.id))
        .sort((a, b) => (a.position as number) - (b.position as number))
      const places = await db.places.bulkGet(stops.map((s) => s.place_id as string))
      return stops.map((_, i) => (places[i] ? placeNameOfRow(places[i]) : ''))
    }, [dayId, keptKey]) ?? []
  )
}

/** One proposal: day list with its issues, and apply (all or per day) or discard. */
export function ProposalView({ tripId, run, canEdit }: { tripId: string; run: PlannerRun; canEdit: boolean }) {
  const { t } = useTranslation('planner')
  const { formatNumber } = useFormatters()
  const duration = (minutes: number | null): string | null => {
    if (!minutes) return null
    return minutes >= 60
      ? t('proposal.hours', { hours: formatNumber(Math.round((minutes / 60) * 10) / 10) })
      : t('proposal.minutes', { count: minutes })
  }
  // Lodging nights are 0-based inside their stay; the proposal shows them 1-based.
  const nightsText = (first: number, last: number) =>
    first === last
      ? t('proposal.lodgings.nights', { count: 1, first: formatNumber(first + 1) })
      : t('proposal.lodgings.nights', { count: last - first + 1, first: formatNumber(first + 1), last: formatNumber(last + 1) })
  const client = useQueryClient()
  const removed = useRemovedStops(run)
  const proposal = run.proposal!
  const days = proposal.days.map((day, index) => ({
    day,
    index,
    applied: run.applied_days.includes(index),
    blocked: day.stops.some((s) => s.unresolved),
  }))
  const pending = days.filter((d) => !d.applied)
  // With one day, "Apply all" already applies it: a per-day button would do the same thing twice.
  const singleDay = days.length === 1
  // Stays are applied whole (the server refuses a part of one), so only "Apply all" is offered.
  const stays = proposal.stays ?? []
  const hasStays = stays.length > 0
  const stayStarts = new Map<number, { stay: (typeof stays)[number]; index: number }>()
  let first = 0
  for (const [index, stay] of stays.entries()) {
    stayStarts.set(first, { stay, index })
    first += stay.nights
  }
  const staysBlocked = stays.some((s) => s.unresolved)
  const stopIssues = (day: number, stop: number) =>
    proposal.issues.filter((i) => i.day_index === day && i.stop_index === stop)

  const change = useMutation({
    mutationFn: async (action: { kind: 'apply'; days?: number[] } | { kind: 'discard' }) =>
      action.kind === 'apply' ? applyRun(tripId, run.id, action.days) : discardRun(tripId, run.id),
    onSuccess: async (updated, action) => {
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) =>
        (all ?? []).map((r) => (r.id === updated.id ? updated : r)),
      )
      if (action.kind === 'apply') {
        // The server wrote days and stops: pull them and refresh the warnings.
        await syncEngine.syncNow()
        void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey })
        void client.invalidateQueries({ queryKey: scheduleKeys(tripId) })
      }
    },
    onError: () => void client.invalidateQueries({ queryKey: runsQuery(tripId).queryKey }),
  })
  const busy = change.isPending
  const error =
    change.error && (change.error instanceof ApiError ? apiErrorText(change.error) : t('proposal.genericError'))

  return (
    <div className="planner__card">
      {run.prompt && <p className="planner__prompt">{run.prompt}</p>}
      <Issues issues={proposal.issues.filter((i) => i.day_index === null)} />
      {proposal.assumptions.length > 0 && (
        <ul className="planner__assumptions" aria-label={t('proposal.assumptions')}>
          {proposal.assumptions.map((a, i) => (
            <li key={i}>{a}</li>
          ))}
        </ul>
      )}
      {days.map(({ day, index, applied, blocked }) => (
        <section key={index} className="planner__day" aria-labelledby={`${run.id}-day-${index}`}>
          <div className="planner__day-head">
            <h3 id={`${run.id}-day-${index}`} className="planner__day-title">
              {day.title ?? t('proposal.dayTitle', { number: index + 1 })}
            </h3>
            {applied && <span className="planner__state">{t('proposal.applied')}</span>}
            {!applied && canEdit && !singleDay && !hasStays && (
              <button
                type="button"
                className="planner__button"
                aria-label={t('proposal.applyDay', { number: index + 1 })}
                disabled={busy || blocked}
                onClick={() => change.mutate({ kind: 'apply', days: [index] })}
              >
                {t('proposal.apply')}
              </button>
            )}
          </div>
          {stayStarts.has(index) && (
            <>
              <p className="planner__state">
                {t('proposal.stay', { name: stayStarts.get(index)!.stay.name, count: stayStarts.get(index)!.stay.nights })}
              </p>
              <PlaceCheck
                tripId={tripId}
                runId={run.id}
                item={stayStarts.get(index)!.stay}
                name={stayStarts.get(index)!.stay.name}
                target={{ stay_index: stayStarts.get(index)!.index }}
                canEdit={canEdit}
              />
            </>
          )}
          {stayStarts.has(index) && (stayStarts.get(index)!.stay.lodgings?.length ?? 0) > 0 && (
            <ul className="planner__lodgings" aria-label={t('proposal.lodgingsLabel')}>
              {stayStarts.get(index)!.stay.lodgings!.map((lodging, l) => (
                <li key={l} className="planner__lodging">
                  <span className="planner__stop-name">{lodging.name}</span>
                  <span className="planner__stop-meta">{nightsText(lodging.first_night, lodging.last_night)}</span>
                  <PlaceCheck
                    tripId={tripId}
                    runId={run.id}
                    item={lodging}
                    name={lodging.name}
                    target={{ stay_index: stayStarts.get(index)!.index, lodging_index: l }}
                    canEdit={canEdit}
                  />
                </li>
              ))}
            </ul>
          )}
          <Issues issues={proposal.issues.filter((i) => i.day_index === index && i.stop_index === null)} />
          <ol className="planner__stops">
            {day.stops.map((stop, s) => (
              <li key={s} className="planner__stop">
                <span className="planner__stop-name">{stop.name}</span>
                <span className="planner__stop-meta">
                  {[STOP_KIND_LABEL[stop.kind as StopKind] ?? stop.kind, duration(stop.duration_minutes)].filter(Boolean).join(' · ')}
                </span>
                {stop.unresolved && <span className="planner__issue" data-severity="warning">{t('proposal.notFound')}</span>}
                <PlaceCheck tripId={tripId} runId={run.id} item={stop} name={stop.name} target={{ day_index: index, stop_index: s }} canEdit={canEdit} />
                {stop.reason && <span className="planner__stop-reason">{stop.reason}</span>}
                <Issues issues={stopIssues(index, s)} />
              </li>
            ))}
          </ol>
          {removed.length > 0 && !applied && (
            <div className="planner__removed">
              <h4 className="planner__removed-title">{t('proposal.willBeRemoved')}</h4>
              <ul className="planner__stops">
                {removed.map((name, i) => (
                  <li key={i} className="planner__stop">
                    <span className="planner__stop-name">{name || t('proposal.unnamedStop')}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {blocked && !applied && canEdit && (
            <p className="planner__state">{t('proposal.blocked')}</p>
          )}
        </section>
      ))}
      {error && (
        <p role="alert" className="planner__error">
          {error}
        </p>
      )}
      {canEdit && (
        <div className="planner__actions">
          <button
            type="button"
            className="planner__button planner__button--primary"
            disabled={busy || pending.length === 0 || pending.some((d) => d.blocked) || staysBlocked}
            onClick={() => change.mutate({ kind: 'apply' })}
          >
            {t('proposal.applyAll')}
          </button>
          <button type="button" className="planner__button" disabled={busy} onClick={() => change.mutate({ kind: 'discard' })}>
            {t('proposal.discard')}
          </button>
        </div>
      )}
    </div>
  )
}
