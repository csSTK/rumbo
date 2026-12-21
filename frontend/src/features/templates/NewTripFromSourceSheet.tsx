import { useNavigate } from '@tanstack/react-router'
import { useId, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { syncEngine } from '../../shared/offline/instance'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { Sheet } from '../../shared/ui/Sheet'
import type { Trip } from '../trips/api'
import { createTripFromTemplate, duplicateTrip } from './api'
import '../trips/create-trip-sheet.css'

const MAX_TITLE = 200

/** What the new trip is made from: another trip (Duplicate) or a saved template (Use template). */
export type TripSource = { kind: 'trip' | 'template'; id: string; title: string }

/**
 * Creates a trip on the server from a source plan: title (prefilled with the source's) and an optional start
 * date, no bookings, expenses, photos or private notes. Template mode (`source.kind === 'template'`) is for
 * My templates and Where to?. Needs a connection; on success the local store syncs, then the new trip opens.
 */
export function NewTripFromSourceSheet({
  source,
  onClose,
  onCreated,
  replaceEntry = false,
}: {
  source: TripSource
  onClose: () => void
  /** Called with the new trip after it was created; the sheet opens the trip itself afterwards. */
  onCreated?: (trip: Trip) => void
  /** Open the trip by replacing the current history entry (a sheet that lives in the address, like ?new). */
  replaceEntry?: boolean
}) {
  const { t } = useTranslation('templates')
  const online = useOnlineStatus()
  const navigate = useNavigate()
  const section = source.kind === 'trip' ? 'duplicate' : 'use'
  const offlineId = useId()
  const titleRef = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState(source.title.slice(0, MAX_TITLE))
  const [start, setStart] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const failed = error !== null

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !online || !title.trim()) return
    setSaving(true)
    setError(null)
    const body = { title: title.trim(), start_date: start || null }
    try {
      const trip = await (source.kind === 'trip' ? duplicateTrip(source.id, body) : createTripFromTemplate(source.id, body))
      // The trip exists on the server only: pull it into the local store before the page reads it.
      await syncEngine.syncNow().catch(() => undefined)
      onCreated?.(trip)
      void navigate({ to: '/trips/$tripId', params: { tripId: trip.id }, search: { overview: true }, ...(replaceEntry ? { replace: true } : {}) })
      // TripPage stays mounted across trips, so the sheet must close itself.
      onClose()
    } catch (e) {
      setError(e)
      setSaving(false)
    }
  }

  return createPortal(
    <Sheet label={t(`${section}.title`)} onClose={onClose} initialFocus={titleRef}>
      <form className="sheet__form" noValidate onSubmit={(e) => void onSubmit(e)}>
        <h2 className="sheet__title">{t(`${section}.title`)}</h2>
        <div className="sheet__field">
          <label className="sheet__label" htmlFor="from-source-title">
            {t(`${section}.titleLabel`)}
          </label>
          <input
            id="from-source-title"
            ref={titleRef}
            className="sheet__input"
            maxLength={MAX_TITLE}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="sheet__field">
          <label className="sheet__label" htmlFor="from-source-start">
            {t(`${section}.startDateLabel`)}
          </label>
          <input
            id="from-source-start"
            className="sheet__input"
            type="date"
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />
          <p className="sheet__text">{t(`${section}.startDateHint`)}</p>
        </div>
        <p className="sheet__text">{t('duplicate.copies')}</p>
        {!online && (
          <p id={offlineId} className="sheet__text">
            {t('sheet.offline')}
          </p>
        )}
        {failed && (
          <p role="alert" className="sheet__notice">
            {anyErrorText(error)}
          </p>
        )}
        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t('sheet.cancel')}
          </button>
          <button type="submit" className="sheet__button" disabled={!online || saving || !title.trim()} aria-describedby={online ? undefined : offlineId}>
            {saving ? t('sheet.working') : t(`${section}.submit`)}
          </button>
        </div>
      </form>
    </Sheet>,
    document.body,
  )
}
