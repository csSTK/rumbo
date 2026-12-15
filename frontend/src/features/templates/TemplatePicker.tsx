import { useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { Sheet } from '../../shared/ui/Sheet'
import { STYLE_LABEL, type TravelStyle } from '../trips/api'
import { RoutePreviewView } from '../trips/RoutePreview'
import type { TripTemplate } from './api'
import '../trips/create-trip-sheet.css'
import './templates.css'

/**
 * Lists the user's templates (name, style, day count, small route preview) for 'Start from a template' in
 * Where to?. The list may come from the offline copy; picking one is always possible, creating the trip
 * is gated by the next sheet.
 */
export function TemplatePicker({
  templates,
  onPick,
  onClose,
}: {
  templates: TripTemplate[]
  onPick: (template: TripTemplate) => void
  onClose: () => void
}) {
  const { t } = useTranslation('templates')
  const online = useOnlineStatus()
  const closeRef = useRef<HTMLButtonElement>(null)

  return createPortal(
    <Sheet label={t('picker.title')} onClose={onClose} initialFocus={closeRef}>
      <div className="sheet__form">
        <h2 className="sheet__title">{t('picker.title')}</h2>
        {!online && (
          <p role="status" className="sheet__text">
            {t('offline.notice')}
          </p>
        )}
        <ul className="template-picker__list">
          {templates.map((template) => {
            const style = STYLE_LABEL[template.travel_style as TravelStyle] as string | undefined
            return (
              <li key={template.id}>
                <button type="button" className="template-picker__item" onClick={() => onPick(template)}>
                  <span className="template-picker__preview">
                    <RoutePreviewView coordinates={template.preview_points} />
                  </span>
                  <span className="template-picker__text">
                    <span className="template-picker__name">{template.title}</span>
                    <span className="template-picker__meta">
                      {style && <span className="templates__chip">{style}</span>}
                      <span className="templates__chip">{t('page.days', { count: template.day_count })}</span>
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
        <div className="sheet__actions">
          <button ref={closeRef} type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t('sheet.cancel')}
          </button>
        </div>
      </div>
    </Sheet>,
    document.body,
  )
}
