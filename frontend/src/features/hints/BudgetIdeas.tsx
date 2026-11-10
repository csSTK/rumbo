import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { ApiError } from '../../shared/api/apiFetch'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import type { Poi } from '../pois/api'
import { aiSettingsQuery } from '../settings/ai/api'
import type { StopKind } from '../trips/api'
import { usePendingChanges } from '../trips/hooks'
import { PlusIcon } from '../trips/day/icons'
import { fetchAiHints, hintsQuery, safeUrl } from './api'
import './hints.css'

const FALLBACK: Record<string, string> = {
  no_key: 'Add your API key in settings.',
  limit: 'Daily AI limit reached.',
  error: 'The AI could not answer right now.',
  rate: 'Too many searches. Try again in a minute.',
}

const isRateLimited = (e: unknown) => e instanceof ApiError && e.status === 429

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
  const online = useOnlineStatus()
  const hints = useQuery({ ...hintsQuery(tripId, dayId), enabled: online })
  const ai = useQuery({ ...aiSettingsQuery, enabled: online })
  const active = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const keyOk = active?.status === 'valid'
  const aiHints = useMutation({ mutationFn: () => fetchAiHints(tripId, dayId) })

  // The hints are built from the server's stops; local day edits reach it through sync. Once the
  // outbox drains, the cached hints (60 s stale time) describe the old day, so refetch them.
  const client = useQueryClient()
  const pending = usePendingChanges()
  const lastPending = useRef(pending)
  useEffect(() => {
    if (lastPending.current !== undefined && lastPending.current > 0 && pending === 0) {
      void client.invalidateQueries({ queryKey: hintsQuery(tripId, dayId).queryKey })
    }
    lastPending.current = pending
  }, [pending, client, tripId, dayId])

  if (online && !hints.data && isRateLimited(hints.error)) {
    return (
      <section className="budget-ideas" aria-label="Budget ideas">
        <h2 className="budget-ideas__title">Budget ideas</h2>
        <p role="status" className="day-sheet__hint">
          {FALLBACK.rate}
        </p>
      </section>
    )
  }
  if (!online || !hints.data) return null
  const { options, links } = hints.data
  const safeLinks = links.flatMap((l) => {
    const href = safeUrl(l.url)
    return href ? [{ ...l, href }] : []
  })
  if (options.length === 0 && safeLinks.length === 0 && !keyOk) return null

  const result = aiHints.data
  const failed = aiHints.isError
    ? isRateLimited(aiHints.error)
      ? FALLBACK.rate
      : aiHints.error instanceof ApiError && aiHints.error.code === 'AI_DAILY_LIMIT'
        ? FALLBACK.limit
        : FALLBACK.error
    : result && !result.ai
      ? FALLBACK[result.fallback_reason ?? 'error']
      : null

  return (
    <section className="budget-ideas" aria-label="Budget ideas">
      <h2 className="budget-ideas__title">Budget ideas</h2>
      {options.length > 0 && (
        <ul className="budget-ideas__list">
          {options.map((p) => (
            <li key={p.id} className="budget-ideas__item">
              <span className="stop-row__text">
                <span className="stop-row__name">{p.name}</span>
                <span className="stop-row__meta">{p.address ?? p.category ?? p.country_code}</span>
              </span>
              {canEdit && (
                <button
                  type="button"
                  className="budget-ideas__add"
                  aria-label={`Add ${p.name} as stop`}
                  onClick={() => onAdd(p, 'sleep')}
                >
                  <PlusIcon />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {safeLinks.length > 0 && (
        <div className="budget-ideas__links">
          {safeLinks.map((l) => (
            <a key={l.href} className="budget-ideas__link" href={l.href} target="_blank" rel="noopener noreferrer">
              {l.label}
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
              {aiHints.isPending ? 'Thinking' : 'Get AI ideas'}
            </button>
          )}
          {aiHints.isPending && (
            <p role="status" aria-live="polite" className="day-sheet__hint">
              Thinking
            </p>
          )}
          {result?.ai && result.hints.length === 0 && (
            <p role="status" className="day-sheet__hint">
              No ideas this time.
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
                        Open link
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
