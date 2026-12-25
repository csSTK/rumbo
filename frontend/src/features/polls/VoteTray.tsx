import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText } from '../../shared/api/errorText'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { createPoll, pollsKey, type Poll } from './api'
import type { VoteTray as Tray } from './useVoteTray'

/** The candidates collected with "Add to vote" and the question; Start vote creates the poll. */
export function VoteTray({
  tripId,
  dayId,
  tray,
  starting = false,
  onStarted,
}: {
  tripId: string
  dayId: string
  tray: Tray
  starting?: boolean
  onStarted?: () => void
}) {
  const { t } = useTranslation('polls')
  const client = useQueryClient()
  const online = useOnlineStatus()
  const questionId = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const [question, setQuestion] = useState('')
  const start = useMutation({
    mutationFn: () =>
      createPoll(tripId, { question: question.trim(), day_id: dayId, place_ids: tray.candidates.map((c) => c.id) }),
    onSuccess: (created) => {
      client.setQueryData<Poll[]>(pollsKey(tripId), (all) => [...(all ?? []), created])
      tray.clear()
      setQuestion('')
      onStarted?.()
    },
  })

  // "Start a vote" opens the form at the end of a long panel: bring its heading into view and move focus there.
  useEffect(() => {
    const title = titleRef.current
    if (!starting || !title) return
    title.focus({ preventScroll: true })
    if (typeof title.scrollIntoView === 'function') {
      title.scrollIntoView({ block: 'start', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    }
  }, [starting])

  if (tray.candidates.length === 0 && !starting) return null
  const ready = online && tray.candidates.length >= 2 && question.trim().length > 0 && !start.isPending
  const error = start.error && (start.error instanceof ApiError ? apiErrorText(start.error) : t('tray.failed'))

  return (
    <div className="vote-tray">
      <h3 ref={titleRef} tabIndex={-1} className="vote-tray__title">{t('tray.title')}</h3>
      <ul className="vote-tray__list" aria-label={t('tray.candidates')}>
        {tray.candidates.map((c) => (
          <li key={c.id} className="vote-tray__item">
            <span className="vote-tray__name">{c.name}</span>
            <button
              type="button"
              className="vote-tray__remove"
              aria-label={t('tray.remove', { name: c.name })}
              onClick={() => tray.remove(c.id)}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      {tray.candidates.length === 0 && <p className="day-sheet__hint">{t('tray.addFirst')}</p>}
      {tray.candidates.length === 1 && <p className="day-sheet__hint">{t('tray.needMore')}</p>}
      <label htmlFor={questionId} className="vote-tray__label">
        {t('tray.question')}
      </label>
      <input
        id={questionId}
        className="vote-tray__input"
        maxLength={300}
        placeholder={t('tray.placeholder')}
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
      />
      {!online && <p className="day-sheet__hint">{t('tray.needsConnection')}</p>}
      {error && (
        <p role="alert" className="day-sheet__notice">
          {error}
        </p>
      )}
      <button type="button" className="day-sheet__primary" disabled={!ready} onClick={() => start.mutate()}>
        {t('tray.start')}
      </button>
    </div>
  )
}
