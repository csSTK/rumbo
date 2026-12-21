import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText, runErrorText } from '../../shared/api/errorText'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { MapMarker } from '../map/TripMap'
import { GlassSheet } from '../trips/day/GlassSheet'
import { createDraft, type PlannerRun, runsQuery } from './api'
import { CloseIcon } from './icons'
import { ProposalView } from './ProposalView'
import { RunError } from './RunError'
import { RunProgress } from './RunProgress'

const SHOWN_RUNS = 5

/** Message for a failed create call; the server texts for 409 and unknown errors are already plain. */
function createError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'AI_KEY_REQUIRED') return i18n.t('planner:start.keyRequired')
    if (err.code === 'AI_DAILY_LIMIT') return i18n.t('planner:start.dailyLimit')
    return apiErrorText(err)
  }
  return i18n.t('planner:start.draftFailed')
}

/** Markers for the days of a proposal that are not applied yet, from places already on this device. */
export function previewMarkers(run: PlannerRun | undefined, places: Map<string, [number, number]>): MapMarker[] {
  if (!run?.proposal) return []
  return run.proposal.days.flatMap((day, d) => {
    if (run.applied_days.includes(d)) return []
    return day.stops.flatMap((stop, s): MapMarker[] => {
      // The proposal carries the coordinates; the local store is only a fallback for older runs.
      const at: [number, number] | undefined =
        typeof stop.longitude === 'number' && typeof stop.latitude === 'number'
          ? [stop.longitude, stop.latitude]
          : stop.place_id
            ? places.get(stop.place_id)
            : undefined
      if (!at) return []
      return [
        {
          id: `proposed-${run.id}-${d}-${s}`,
          name: i18n.t('planner:sheet.proposed', { name: stop.name }),
          lngLat: at,
          destination: s === day.stops.length - 1,
          proposed: true,
        },
      ]
    })
  })
}

/** Draft prompt, progress of running drafts, and the proposals waiting for a decision. */
export function PlannerSheet({
  tripId,
  runs,
  canDraft,
  canEdit,
  onClose,
  onPreview,
}: {
  tripId: string
  runs: PlannerRun[]
  canDraft: boolean
  canEdit: boolean
  onClose: () => void
  onPreview: (markers: MapMarker[]) => void
}) {
  const { t } = useTranslation('planner')
  const client = useQueryClient()
  const [prompt, setPrompt] = useState('')
  const [announce, setAnnounce] = useState('')
  const [needsPrompt, setNeedsPrompt] = useState(false)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const seen = useRef(new Map<string, PlannerRun['status']>())
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Escape in the prompt must not throw away what was typed.
      if (e.key === 'Escape' && !(e.target instanceof HTMLTextAreaElement)) onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const shown = [...runs]
    .filter((r) => r.kind === 'draft' && r.status !== 'discarded')
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, SHOWN_RUNS)

  // The newest proposal waiting for a decision is the one drawn on the map.
  const previewed = shown.find((r) => r.status === 'proposed')
  const placeIds = useMemo(
    () => [...new Set((previewed?.proposal?.days ?? []).flatMap((d) => d.stops.flatMap((s) => (s.place_id ? [s.place_id] : []))))],
    [previewed],
  )
  const places = useLive(
    async () => {
      const rows = await db.places.bulkGet(placeIds)
      return new Map(
        rows.flatMap((p): [string, [number, number]][] =>
          p && typeof p.longitude === 'number' && typeof p.latitude === 'number' ? [[p.id, [p.longitude, p.latitude]]] : [],
        ),
      )
    },
    [placeIds.join(',')],
  )
  const markers = useMemo(() => previewMarkers(previewed, places ?? new Map()), [previewed, places])
  useEffect(() => {
    onPreview(markers)
    return () => onPreview([])
  }, [markers, onPreview])

  // Announce a draft that finishes while the sheet is open (once per transition from running).
  // Only drafts are announced: a reflow ("Fix this day") must not read as "Draft ready" or "Draft failed".
  useEffect(() => {
    for (const r of runs) {
      if (r.kind !== 'draft') continue
      const before = seen.current.get(r.id)
      seen.current.set(r.id, r.status)
      if (before !== 'running') continue
      if (r.status === 'proposed') setAnnounce(t('sheet.ready'))
      else if (r.status === 'failed') setAnnounce(t('sheet.failedAnnounce', { error: runErrorText(r.error_code, r.error) ?? t('sheet.unknownError') }))
    }
  }, [runs, t])

  const start = useMutation({
    mutationFn: () => createDraft(tripId, prompt.trim()),
    onSuccess: (run) => {
      setPrompt('')
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) => [run, ...(all ?? [])])
      void client.invalidateQueries({ queryKey: runsQuery(tripId).queryKey })
    },
  })

  // The button stays enabled (also while a proposal is shown); an empty prompt sends nothing and asks for one.
  function submit(e: FormEvent) {
    e.preventDefault()
    if (start.isPending) return
    if (!prompt.trim()) {
      setNeedsPrompt(true)
      promptRef.current?.focus()
      return
    }
    setNeedsPrompt(false)
    start.mutate()
  }

  return (
    <GlassSheet label={t('sheet.title')}>
      <div className="planner">
        <div className="planner__header">
          <h2 className="planner__title">{t('sheet.title')}</h2>
          <button type="button" className="planner__icon-button" aria-label={t('sheet.closeLabel')} onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <div role="status" aria-live="polite" className="visually-hidden" data-testid="planner-live">
          {announce}
        </div>
        {canDraft && (
          <form className="planner__form" onSubmit={submit}>
            <label className="planner__label" htmlFor="planner-prompt">
              {t('sheet.promptLabel')}
            </label>
            <textarea
              id="planner-prompt"
              ref={promptRef}
              className="planner__input"
              rows={3}
              maxLength={4000}
              placeholder={t('sheet.promptPlaceholder')}
              value={prompt}
              aria-invalid={needsPrompt}
              aria-describedby={needsPrompt ? 'planner-prompt-hint' : undefined}
              onChange={(e) => {
                setPrompt(e.target.value)
                setNeedsPrompt(false)
              }}
            />
            <p id="planner-prompt-hint" role="status" className="planner__hint">
              {needsPrompt ? t('sheet.promptNeeded') : ''}
            </p>
            <button type="submit" className="planner__button planner__button--primary" disabled={start.isPending}>
              {t('sheet.submit')}
            </button>
            {start.isError && (
              <p role="alert" className="planner__error">
                {createError(start.error)}
              </p>
            )}
          </form>
        )}
        {canEdit && !canDraft && <p className="planner__hint">{t('sheet.needKey')}</p>}
        {shown.length === 0 && canDraft && <p className="planner__hint">{t('sheet.intro')}</p>}
        {shown.map((run) => (
          <div key={run.id} className="planner__run">
            {run.status === 'running' && <RunProgress prompt={run.prompt} />}
            {run.status === 'failed' && (
              <div className="planner__card">
                <p className="planner__prompt">{run.prompt}</p>
                <RunError error={run.error} code={run.error_code} fallback={t('sheet.draftFailed')} />
              </div>
            )}
            {run.status === 'applied' && (
              <div className="planner__card">
                <p className="planner__prompt">{run.prompt}</p>
                <p className="planner__state">{t('sheet.appliedToItinerary')}</p>
              </div>
            )}
            {run.status === 'proposed' && run.proposal && <ProposalView tripId={tripId} run={run} canEdit={canEdit} />}
          </div>
        ))}
      </div>
    </GlassSheet>
  )
}
