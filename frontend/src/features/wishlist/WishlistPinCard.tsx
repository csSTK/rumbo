import { useEffect, useRef } from 'react'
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
  const card = useRef<HTMLElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  // Not a modal (no trap): focus moves in on open, and Escape or Close hands it back to the pin.
  useEffect(() => {
    const active = document.activeElement
    // Never the card itself (switching straight from one pin's card to another's) nor body.
    opener.current =
      active instanceof HTMLElement && active !== document.body && !card.current?.contains(active) ? active : null
    card.current?.focus({ preventScroll: true })
  }, [item.id])
  const close = () => {
    const first = opener.current
    onClose()
    // The map may have rebuilt its markers: use the old pin if it is still there, else find it again by id.
    const pin = first?.isConnected ? first : document.querySelector<HTMLElement>(`[data-marker-id="wish-${CSS.escape(item.id)}"]`)
    pin?.focus({ preventScroll: true })
  }
  return (
    <section
      ref={card}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.stopPropagation() // closes only this card, not the sheet or chat behind it
        e.nativeEvent.stopImmediatePropagation()
        close()
      }}
      className="wishlist-pin" data-layout={desktop ? 'desktop' : 'phone'} aria-label={t('pin.label', { name: item.place?.name ?? t('unknownPlace') })}>
      <div className="wishlist-pin__head">
        <h2 className="wishlist-pin__name">{item.place?.name ?? t('unknownPlace')}</h2>
        <button type="button" className="wishlist__icon" aria-label={t('pin.close')} onClick={close}>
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
