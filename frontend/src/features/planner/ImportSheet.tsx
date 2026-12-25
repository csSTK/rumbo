import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText, runErrorText } from '../../shared/api/errorText'
import { i18n } from '../../shared/i18n'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import type { MapMarker } from '../map/TripMap'
import { aiSettingsQuery } from '../settings/ai/api'
import { GlassSheet } from '../trips/day/GlassSheet'
import {
  IMPORT_FILE_ACCEPT,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_TEXT_CHARS,
  importFile,
  importText,
  type PlannerRun,
  runsQuery,
} from './api'
import { CloseIcon } from './icons'
import { previewMarkers } from './PlannerSheet'
import { ProposalView } from './ProposalView'
import { RunError } from './RunError'
import { RunProgress } from './RunProgress'

const SHOWN_RUNS = 3

/**
 * Import a plan: pasted text or one .txt/.md/PDF file becomes a draft run (same progress, review
 * and apply as drafts; applying appends after the existing days). Editors with their own AI key,
 * online only; everyone else sees the reason, viewers only the existing imports.
 */
export function ImportSheet({
  tripId,
  canEdit,
  onClose,
  onPreview,
}: {
  tripId: string
  canEdit: boolean
  onClose: () => void
  onPreview: (markers: MapMarker[]) => void
}) {
  const { t } = useTranslation('planner')
  const client = useQueryClient()
  const online = useOnlineStatus()
  const ai = useQuery({ ...aiSettingsQuery, enabled: online && canEdit })
  const runs = useQuery({ ...runsQuery(tripId), enabled: online })
  const active = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const hasKey = active?.status === 'valid'
  const [text, setText] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [announce, setAnnounce] = useState('')
  const textRef = useRef<HTMLTextAreaElement>(null)
  const seen = useRef(new Map<string, PlannerRun['status']>())
  const headingRef = useRef<HTMLHeadingElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Escape in the text field must not throw away what was pasted.
      if (e.key === 'Escape' && !(e.target instanceof HTMLTextAreaElement)) onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const form = canEdit && online && hasKey
  // Opening the sheet moves focus to its heading, once: no keyboard pops up over the intro and
  // Escape still closes it (the text field keeps its own Escape so typed text survives).
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true })
  }, [])

  const shown = useMemo(
    () =>
      (runs.data ?? [])
        .filter((r) => r.kind === 'import' && r.status !== 'discarded')
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, SHOWN_RUNS),
    [runs.data],
  )

  // The newest proposal waiting for a decision is the one drawn on the map.
  const previewed = shown.find((r) => r.status === 'proposed')
  const markers = useMemo(() => previewMarkers(previewed, new Map()), [previewed])
  useEffect(() => {
    onPreview(markers)
    return () => onPreview([])
  }, [markers, onPreview])

  useEffect(() => {
    for (const r of shown) {
      const before = seen.current.get(r.id)
      seen.current.set(r.id, r.status)
      if (before !== 'running') continue
      if (r.status === 'proposed') setAnnounce(t('import.ready'))
      else if (r.status === 'failed') setAnnounce(runErrorText(r.error_code, r.error) ?? t('import.failed'))
    }
  }, [shown, t])

  const start = useMutation({
    mutationFn: () => (file ? importFile(tripId, file) : importText(tripId, text.trim())),
    onSuccess: (run) => {
      setText('')
      setFile(null)
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) => [run, ...(all ?? [])])
      void client.invalidateQueries({ queryKey: runsQuery(tripId).queryKey })
    },
  })

  function submit(e: FormEvent) {
    e.preventDefault()
    if (start.isPending) return
    if (!file && !text.trim()) {
      setProblem(i18n.t('errors:codes.import_text_empty'))
      textRef.current?.focus()
      return
    }
    if (file && IMPORT_MAX_FILE_BYTES < file.size) {
      setProblem(i18n.t('errors:codes.import_file_too_large'))
      return
    }
    if (!file && IMPORT_MAX_TEXT_CHARS < text.trim().length) {
      setProblem(i18n.t('errors:codes.import_text_too_long'))
      return
    }
    setProblem(null)
    start.mutate()
  }

  const error = problem ?? (start.isError ? (start.error instanceof ApiError ? apiErrorText(start.error) : t('import.startFailed')) : null)

  return (
    <GlassSheet label={t('import.title')}>
      <div className="planner">
        <div className="planner__header">
          <h2 ref={headingRef} tabIndex={-1} className="planner__title">{t('import.title')}</h2>
          <button type="button" className="planner__icon-button" aria-label={t('import.close')} onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <div role="status" aria-live="polite" className="visually-hidden">
          {announce}
        </div>
        {form && (
          <form className="planner__form" onSubmit={submit} noValidate>
            <p className="planner__hint">{t('import.intro')}</p>
            {!file && (
              <>
                <label className="planner__label" htmlFor="import-text">
                  {t('import.textLabel')}
                </label>
                <textarea
                  id="import-text"
                  ref={textRef}
                  className="planner__input"
                  rows={6}
                  placeholder={t('import.textPlaceholder')}
                  value={text}
                  aria-invalid={problem !== null}
                  onChange={(e) => {
                    setText(e.target.value)
                    setProblem(null)
                  }}
                />
              </>
            )}
            <span id="import-file-label" className="planner__label">
              {t('import.fileLabel')}
            </span>
            {file ? (
              <div className="planner__file">
                <span className="planner__prompt">{file.name}</span>
                <button type="button" className="planner__button" aria-label={t('import.removeFileNamed', { name: file.name })} onClick={() => setFile(null)}>
                  {t('import.removeFile')}
                </button>
              </div>
            ) : (
              <label className="planner__button planner__file-pick">
                {t('import.chooseFile')}
                <input
                  type="file"
                  aria-labelledby="import-file-label"
                  aria-describedby="import-file-hint"
                  className="planner__file-input"
                  accept={IMPORT_FILE_ACCEPT}
                  onChange={(e) => {
                    setFile(e.target.files?.[0] ?? null)
                    setProblem(null)
                    e.target.value = ''
                  }}
                />
              </label>
            )}
            <p id="import-file-hint" className="planner__hint">{t('import.fileHint')}</p>
            <button type="submit" className="planner__button planner__button--primary" disabled={start.isPending}>
              {t('import.submit')}
            </button>
            {error && (
              <p role="alert" className="planner__error">
                {error}
              </p>
            )}
          </form>
        )}
        {canEdit && !online && <p className="planner__hint">{t('import.needsConnection')}</p>}
        {canEdit && online && ai.isSuccess && !hasKey && (
          <p className="planner__hint">
            {t('import.needKey')}{' '}
            <Link to="/settings/ai" className="planner__error-link">
              {t('import.openSettings')}
            </Link>
          </p>
        )}
        {shown.map((run) => (
          <div key={run.id} className="planner__run">
            {run.status === 'running' && <RunProgress prompt={run.prompt} label={t('import.progress')} />}
            {run.status === 'failed' && (
              <div className="planner__card">
                {run.prompt && <p className="planner__prompt">{run.prompt}</p>}
                <RunError error={run.error} code={run.error_code} fallback={t('import.failed')} />
              </div>
            )}
            {run.status === 'applied' && (
              <div className="planner__card">
                {run.prompt && <p className="planner__prompt">{run.prompt}</p>}
                <p className="planner__state">{t('import.applied')}</p>
              </div>
            )}
            {run.status === 'proposed' && run.proposal && <ProposalView tripId={tripId} run={run} canEdit={canEdit} />}
          </div>
        ))}
      </div>
    </GlassSheet>
  )
}
