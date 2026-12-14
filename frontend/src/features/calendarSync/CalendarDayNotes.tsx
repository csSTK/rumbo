import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { syncEngine } from '../../shared/offline/instance'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import type { Day } from '../trips/api'
import {
  actOnCalendarItem,
  calendarItemsKey,
  calendarItemsQuery,
  calendarLinkQuery,
  type CalendarItem,
  type CalendarItemAction,
} from './api'
import './calendarSync.css'

type NoteSubject = 'booking' | 'lodging' | 'day' | 'stop'

function noteSubject(kind: CalendarItem['subject_kind']): NoteSubject {
  if (kind === 'lodging_in' || kind === 'lodging_out') return 'lodging'
  return kind
}

/**
 * What the calendar pull left for the open day: stops removed in my calendar (delete here too, or
 * keep) and one-line notes that a calendar change was undone. Online only; renders nothing without
 * a calendar link or without items for this day.
 */
export function CalendarDayNotes({ tripId, day, canEdit }: { tripId: string; day: Day; canEdit: boolean }) {
  const { t } = useTranslation('calendarSync')
  const online = useOnlineStatus()
  const client = useQueryClient()
  const link = useQuery({ ...calendarLinkQuery(tripId), enabled: online })
  const hasLink = link.data?.enabled === true
  const items = useQuery({ ...calendarItemsQuery(tripId), enabled: online && hasLink })
  const idBase = useId()
  const [confirming, setConfirming] = useState<CalendarItem | null>(null)

  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: CalendarItemAction }) => actOnCalendarItem(tripId, id, action),
    onSuccess: async (_void, { id, action }) => {
      client.setQueryData<CalendarItem[]>(calendarItemsKey(tripId), (rows) => rows?.filter((r) => r.id !== id))
      // The server deleted the stop: pull it into the local store.
      if (action === 'confirm') await syncEngine.syncNow().catch(() => undefined)
    },
  })

  if (!online || !hasLink || !items.data) return null
  const stopIds = new Set(day.stops.map((s) => s.id))
  const mine = items.data.filter((i) => i.day_id === day.id || (i.stop_id !== null && stopIds.has(i.stop_id)))
  const removals = mine.filter((i) => i.state === 'pending_removal' && i.stop_id !== null)
  const notes = mine.filter((i) => i.note_code !== null)
  if (removals.length === 0 && notes.length === 0) return null

  return (
    <div className="calendar-notes" role="region" aria-label={t('day.regionLabel')}>
      {removals.map((item) => {
        const name = day.stops.find((s) => s.id === item.stop_id)?.place.name ?? ''
        return (
          <div key={`r-${item.id}`} className="calendar-notes__row">
            <p id={`${idBase}-r-${item.id}`} className="calendar-notes__text">{t('day.removed', { name })}</p>
            <div className="calendar-notes__actions">
              {canEdit && (
                <button type="button" className="calendar-notes__button calendar-notes__button--danger" aria-describedby={`${idBase}-r-${item.id}`} disabled={act.isPending} onClick={() => setConfirming(item)}>
                  {t('day.deleteStop')}
                </button>
              )}
              <button type="button" className="calendar-notes__button" disabled={act.isPending} onClick={() => act.mutate({ id: item.id, action: 'keep' })} aria-describedby={`${idBase}-r-${item.id}`}>
                {t('day.keep')}
              </button>
            </div>
          </div>
        )
      })}
      {notes.map((item) => (
        <div key={`n-${item.id}`} className="calendar-notes__row">
          <p id={`${idBase}-n-${item.id}`} className="calendar-notes__text">
            {item.note_code === 'readonly_reverted'
              ? t(`day.note.readonly_reverted.${noteSubject(item.subject_kind)}`)
              : t(`day.note.${item.note_code}`)}
          </p>
          <div className="calendar-notes__actions">
            <button type="button" className="calendar-notes__button" disabled={act.isPending} onClick={() => act.mutate({ id: item.id, action: 'dismiss-note' })} aria-describedby={`${idBase}-n-${item.id}`}>
              {t('day.dismiss')}
            </button>
          </div>
        </div>
      ))}
      {act.isError && (
        <p role="alert" className="calendar-notes__text calendar-notes__text--error">
          {t('day.error')}
        </p>
      )}
      {confirming && (
        <ConfirmDialog
          title={t('day.deleteTitle')}
          message={t('day.deleteMessage')}
          confirmLabel={t('day.deleteStop')}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            act.mutate({ id: confirming.id, action: 'confirm' })
            setConfirming(null)
          }}
        />
      )}
    </div>
  )
}
