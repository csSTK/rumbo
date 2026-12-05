import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useDesktopLayout } from '../../shared/styles/layout'
import type { WishlistItem } from './api'
import './wishlist.css'

/** The small glass card of a tapped wishlist pin: name, note, "On Day N", and (editors) Add to day and Remove. */
export function WishlistPinCard({
  item,
  dayNumber,
  canEdit,
  noDays = false,
  onAddToDay,
  onRemove,
  onClose,
}: {
  item: WishlistItem
  dayNumber: number | null
  canEdit: boolean
  /** The trip has no days yet: Add to day is disabled with a hint. */
  noDays?: boolean
  onAddToDay: () => void
  onRemove: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('wishlist')
  const desktop = useDesktopLayout()
  return (
    <section className="wishlist-pin" data-layout={desktop ? 'desktop' : 'phone'} aria-label={t('pin.label', { name: item.place?.name ?? t('unknownPlace') })}>
      <div className="wishlist-pin__head">
        <h2 className="wishlist-pin__name">{item.place?.name ?? t('unknownPlace')}</h2>
        <button type="button" className="wishlist__icon" aria-label={t('pin.close')} onClick={onClose}>
          <X size={20} strokeWidth={2} />
        </button>
      </div>
      {dayNumber !== null && <span className="wishlist__chip wishlist__chip--day wishlist-pin__badge">{t('onDay', { n: dayNumber })}</span>}
      {item.note && <p className="wishlist__note">{item.note}</p>}
      {canEdit && noDays && (
        <p id="wishlist-pin-nodays" className="wishlist__meta">
          {t('addToDay.noDays')}
        </p>
      )}
      {canEdit && (
        <div className="wishlist-pin__actions">
          <button type="button" className="wishlist-pin__button" onClick={onRemove}>
            {t('pin.remove')}
          </button>
          <button
            type="button"
            className="wishlist-pin__button wishlist-pin__button--primary"
            disabled={noDays}
            aria-describedby={noDays ? 'wishlist-pin-nodays' : undefined}
            onClick={onAddToDay}
          >
            {t('pin.addToDay')}
          </button>
        </div>
      )}
    </section>
  )
}
