import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { NewTabHint } from '../../shared/ui/NewTabHint'
import { ApiError } from '../../shared/api/apiFetch'
import { AsyncListState } from '../../shared/ui/AsyncListState'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import type { Poi } from '../pois/api'
import { aiSettingsQuery } from '../settings/ai/api'
import type { StopKind } from '../trips/api'
import { useDays, useSyncablePendingChanges } from '../trips/hooks'
import { PlusIcon } from '../trips/day/icons'
import { safeUrl } from '../../shared/url/safeUrl'
import { fetchAiHints, hintsQuery } from './api'
import './hints.css'

const isRateLimited = (e: unknown) => e instanceof ApiError && e.status === 429

// Kinds the hints search asks for (backend HINT_CATEGORIES); anything else gets the generic label.
const KNOWN_KINDS = new Set(['hostel', 'guest_house', 'campsite', 'overnight_parking'])

interface Props {
  tripId: string
  dayId: string
  canEdit: boolean
  onAdd: (poi: Poi, kind: StopKind) => void
}

/**
 * "Budget ideas": cheap places to sleep nearby (OpenStreetMap) and booking-search links, with
 * optional AI tips fetched on demand. Online only; the AI part needs a valid key.
 */
export function BudgetIdeas({ tripId, dayId, canEdit, onAdd }: Props) {
  const { t } = useTranslation('hints')
  const kindLabel = (category: string | null) =>
    category && KNOWN_KINDS.has(category) ? t(`kind.${category}`) : t('kind.generic')
  const online = useOnlineStatus()
  const hints = useQuery({ ...hintsQuery(tripId, dayId), enabled: online })
  const ai = useQuery({ ...aiSettingsQuery, enabled: online })
  const active = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const keyOk = active?.status === 'valid'
  const aiHints = useMutation({ mutationFn: () => fetchAiHints(tripId, dayId) })
  // Same status line as the POI search's add ('Added X to Day N.', pois namespace), so both add paths announce alike.
  const days = useDays(tripId)
  const dayIndex = days?.findIndex((d) => d.id === dayId) ?? -1
  const [added, setAdded] = useState<string | null>(null)
  const addStop = (poi: Poi) => {
    onAdd(poi, 'sleep')
    if (dayIndex >= 0) setAdded(t('search.added', { ns: 'pois', name: poi.name, number: dayIndex + 1 }))
  }

  // The hints are built from the server's stops; local day edits reach it through sync. Once the
  // syncable outbox drains (quarantined and conflicting entries stay put and do not count), the
  // cached hints (60 s stale time) describe the old day, so refetch them once.
  const client = useQueryClient()
  const pending = useSyncablePendingChanges()
  const lastPending = useRef(pending)
  useEffect(() => {
    if (lastPending.current !== undefined && lastPending.current > 0 && pending === 0) {
      void client.invalidateQueries({ queryKey: hintsQuery(tripId, dayId).queryKey })
    }
    lastPending.current = pending
  }, [pending, client, tripId, dayId])

  if (online && !hints.data && (hints.isLoading || hints.isError)) {
    return (
      <section className="budget-ideas" aria-label={t('title')}>
        <h2 className="budget-ideas__title">{t('title')}</h2>
        <AsyncListState
          loading={hints.isLoading}
          error={hints.isError ? (isRateLimited(hints.error) ? t('fallback.rate') : t('fallback.hintsFailed')) : null}
          onRetry={() => void hints.refetch()}
        />
      </section>
    )
  }
  const status = (text: string) => (
    <section className="budget-ideas" aria-label={t('title')}>
      <h2 className="budget-ideas__title">{t('title')}</h2>
      <p role="status" className="day-sheet__hint">
        {text}
      </p>
    </section>
  )
  // Never an empty spot: the timeline's Ideas button scrolls here, so say why there is nothing to show.
  if (!online) return status(t('offline'))
  if (!hints.data) return null
  const { options, links } = hints.data
  const safeLinks = links.flatMap((l) => {
    const href = safeUrl(l.url)
    return href ? [{ ...l, href }] : []
  })
  if (options.length === 0 && safeLinks.length === 0 && !keyOk) return status(t('empty'))

  const result = aiHints.data
  const failed = aiHints.isError
    ? isRateLimited(aiHints.error)
      ? t('fallback.rate')
      : aiHints.error instanceof ApiError && aiHints.error.code === 'AI_DAILY_LIMIT'
        ? t('fallback.limit')
        : t('fallback.error')
    : result && !result.ai
      ? t(`fallback.${result.fallback_reason ?? 'error'}`)
      : null

  return (
    <section className="budget-ideas" aria-label={t('title')}>
      <h2 className="budget-ideas__title">{t('title')}</h2>
      {options.length > 0 && (
        <ul className="budget-ideas__list">
          {options.map((p) => (
            <li key={p.id} className="budget-ideas__item">
              <span className="stop-row__text">
                <span className="stop-row__name">{p.name}</span>
                <span className="stop-row__meta">{p.address ?? kindLabel(p.category)}</span>
              </span>
              {canEdit && (
                <button
                  type="button"
                  className="budget-ideas__add"
                  aria-label={t('addAsStop', { name: p.name })}
                  onClick={() => addStop(p)}
                >
                  <PlusIcon />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {added && (
        <p role="status" className="day-sheet__hint">
          {added}
        </p>
      )}
      {safeLinks.length > 0 && (
        <div className="budget-ideas__links">
          {safeLinks.map((l) => (
            <a key={l.href} className="budget-ideas__link" href={l.href} target="_blank" rel="noopener noreferrer">
              {l.label}
              <NewTabHint />
            </a>
          ))}
        </div>
      )}
      {keyOk && (
        <div className="budget-ideas__ai">
          {!result?.ai && (
            <button
              type="button"
              className="budget-ideas__button"
              disabled={aiHints.isPending}
              onClick={() => aiHints.mutate()}
            >
              {t('getAi')}
            </button>
          )}
          {aiHints.isPending && (
            <p role="status" aria-live="polite" className="day-sheet__hint">
              {t('thinking')}
            </p>
          )}
          {result?.ai && result.hints.length === 0 && (
            <p role="status" className="day-sheet__hint">
              {t('none')}
            </p>
          )}
          {failed && (
            <p role="status" className="day-sheet__hint">
              {failed}
            </p>
          )}
          {result?.ai && (
            <ul className="budget-ideas__list">
              {result.hints.map((h, i) => {
                const href = safeUrl(h.url)
                return (
                  <li key={i} className="budget-ideas__tip">
                    <span>{h.text}</span>
                    {href && (
                      <a className="budget-ideas__link" href={href} target="_blank" rel="noopener noreferrer">
                        {t('openLink')}
                        <NewTabHint />
                      </a>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
