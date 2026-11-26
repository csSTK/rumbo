import { Link } from '@tanstack/react-router'
import { Ellipsis } from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { CalendarFeedSheet } from '../export/CalendarFeedSheet'
import { ExportMenu } from '../export/ExportMenu'
import './trip-overflow-menu.css'

const ITEMS = '[role="menuitem"]:not(:disabled)'

/**
 * Desktop trip header: one "more" button with Members, Share (owner), Export and the offline map
 * (docs/DESIGN.md, "Trip header overflow"). The section links live in the rail.
 */
export function TripOverflowMenu({
  tripId,
  selectedDayId,
  isOwner,
  online,
  onShare,
  children,
}: {
  tripId: string
  selectedDayId: string | null
  isOwner: boolean
  online: boolean
  onShare: () => void
  /** The offline map control; shown below the items. */
  children?: ReactNode
}) {
  const { t } = useTranslation('trips')
  const [open, setOpen] = useState(false)
  const [feedOpen, setFeedOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const hintId = useId()
  const exportLabelId = useId()

  // Open: focus the first item. A press outside closes the menu without moving focus.
  useEffect(() => {
    if (!open) return
    listRef.current?.querySelector<HTMLElement>(ITEMS)?.focus()
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [open])

  const close = () => {
    setOpen(false)
    triggerRef.current?.focus()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = Array.from(listRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])
    if (!items.length) return
    const at = items.indexOf(document.activeElement as HTMLElement)
    const step = e.key === 'ArrowDown' ? 1 : -1
    items[(at + step + items.length) % items.length]?.focus()
    e.preventDefault()
  }

  return (
    <div className="trip-overflow" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="trip-overflow__trigger"
        aria-label={t('overflow.trigger')}
        title={t('overflow.trigger')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <Ellipsis size={20} strokeWidth={2} aria-hidden="true" />
      </button>
      {/* The offline map control keeps its download running while the menu is closed. */}
      <div className="trip-overflow__panel" id={panelId} hidden={!open}>
        {open && (
          <div role="menu" aria-label={t('overflow.label')} className="trip-overflow__list" ref={listRef}>
            <Link
              to="/trips/$tripId/members"
              params={{ tripId }}
              role="menuitem"
              className="trip-overflow__item"
              onClick={() => setOpen(false)}
            >
              {t('page.members')}
            </Link>
            {isOwner && (
              <button
                type="button"
                role="menuitem"
                className="trip-overflow__item"
                disabled={!online}
                aria-describedby={online ? undefined : hintId}
                onClick={() => {
                  setOpen(false)
                  onShare()
                }}
              >
                {t('page.share')}
              </button>
            )}
            {isOwner && !online && (
              <p id={hintId} className="trip-overflow__hint">
                {t('page.shareOffline')}
              </p>
            )}
            <div role="group" aria-labelledby={exportLabelId} className="trip-overflow__group">
              <span id={exportLabelId} className="trip-overflow__caption">
                {t('overflow.export')}
              </span>
              <ExportMenu
                tripId={tripId}
                selectedDayId={selectedDayId}
                embedded={{ onDone: () => close(), onSubscribe: () => setFeedOpen(true) }}
              />
            </div>
          </div>
        )}
        {children && <div className="trip-overflow__offline">{children}</div>}
      </div>
      {feedOpen && <CalendarFeedSheet tripId={tripId} onClose={() => setFeedOpen(false)} />}
    </div>
  )
}
