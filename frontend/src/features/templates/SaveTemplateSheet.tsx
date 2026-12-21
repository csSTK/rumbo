import { Link } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { Sheet } from '../../shared/ui/Sheet'
import { saveSharedAsTemplate, saveTripAsTemplate, templatesKey } from './api'
import '../trips/create-trip-sheet.css'
import './templates.css'

const MAX_TITLE = 200
const MAX_DESCRIPTION = 2000

/** The trip to save: one of the user's own (`tripId`) or a shared page's trip (`token`, plan without notes). */
export type SaveTemplateSource = { tripId: string; token?: undefined } | { token: string; tripId?: undefined }

/**
 * Saves a trip's plan as a template: name (prefilled with the trip title) and an optional description.
 * Needs a connection. After saving the sheet confirms and links to My templates.
 */
export function SaveTemplateSheet({
  tripId,
  token,
  tripTitle,
  onClose,
}: SaveTemplateSource & { tripTitle: string; onClose: () => void }) {
  const { t } = useTranslation('templates')
  const online = useOnlineStatus()
  const client = useQueryClient()
  const nameRef = useRef<HTMLInputElement>(null)
  const savedRef = useRef<HTMLHeadingElement>(null)
  const offlineId = useId()
  const [title, setTitle] = useState(tripTitle.slice(0, MAX_TITLE))
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<unknown>(null)

  // The submit button unmounts on success: move focus to the confirmation so it is announced. A layout effect runs in
  // the same commit that shows the confirmation, so focus is never left on <body> for a frame (or a slow task).
  useLayoutEffect(() => {
    if (saved) savedRef.current?.focus()
  }, [saved])

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !online || !title.trim()) return
    setSaving(true)
    setError(null)
    try {
      const body = { title: title.trim(), description: description.trim() || null }
      if (token !== undefined) await saveSharedAsTemplate(token, body)
      else await saveTripAsTemplate(tripId, body)
      await client.invalidateQueries({ queryKey: templatesKey })
      setSaved(true)
    } catch (e) {
      setError(e)
    }
    setSaving(false)
  }

  return createPortal(
    <Sheet label={t('save.title')} onClose={onClose} initialFocus={saved ? undefined : nameRef}>
      {saved ? (
        <div className="sheet__form">
          <h2 ref={savedRef} tabIndex={-1} className="sheet__title sheet__success-title">
            {t('save.title')}
          </h2>
          <p role="status" className="sheet__text">
            {t('save.saved')}
          </p>
          <Link to="/templates" className="sheet__button sheet__button--link">
            {t('menu.myTemplates')}
          </Link>
          <div className="sheet__actions">
            <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
              {t('sheet.close')}
            </button>
          </div>
        </div>
      ) : (
        <form className="sheet__form" noValidate onSubmit={(e) => void onSubmit(e)}>
          <h2 className="sheet__title">{t('save.title')}</h2>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="save-template-title">
              {t('save.titleLabel')}
            </label>
            <input
              id="save-template-title"
              ref={nameRef}
              className="sheet__input"
              maxLength={MAX_TITLE}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor="save-template-description">
              {t('save.descriptionLabel')}
            </label>
            <textarea
              id="save-template-description"
              className="sheet__input sheet__input--multiline"
              rows={3}
              maxLength={MAX_DESCRIPTION}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <p className="sheet__text">{token !== undefined ? t('save.copiesShared') : t('save.copies')}</p>
          {!online && (
            <p id={offlineId} className="sheet__text">
              {t('sheet.offline')}
            </p>
          )}
          {error !== null && (
            <p role="alert" className="sheet__notice">
              {anyErrorText(error)}
            </p>
          )}
          <div className="sheet__actions">
            <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
              {t('sheet.cancel')}
            </button>
            <button type="submit" className="sheet__button" disabled={!online || saving || !title.trim()} aria-describedby={online ? undefined : offlineId}>
              {saving ? t('sheet.working') : t('save.submit')}
            </button>
          </div>
        </form>
      )}
    </Sheet>,
    document.body,
  )
}
