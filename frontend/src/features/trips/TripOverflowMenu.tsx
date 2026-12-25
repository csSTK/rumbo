import { Link } from '@tanstack/react-router'
import { Ellipsis } from 'lucide-react'
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { TripCalendarSheet } from '../calendarSync/TripCalendarSheet'
import { CalendarFeedSheet } from '../export/CalendarFeedSheet'
import { ExportMenu } from '../export/ExportMenu'
import { subscribeTileDownloads, tileDownloadFailed } from '../map/offlineTiles'
import { useTrip } from './hooks'
import './trip-overflow-menu.css'

const ROUTES = {
  today: '/trips/$tripId/today',
  members: '/trips/$tripId/members',
  checklist: '/trips/$tripId/checklist',
  wishlist: '/trips/$tripId/wishlist',
  story: '/trips/$tripId/story',
} as const

const ITEMS = '[role="menuitem"]:not(:disabled)'

/**
 * Trip header overflow menu (docs/DESIGN.md, "Trip header overflow"). Desktop: Quick setup (editors), Members, Share (owner), Essentials,
 * Export, Sync to calendar, Duplicate trip, Save as template and the offline map; the section links live in the rail. Phone (`sections`): Today, Edit, Quick setup, Share,
 * Members, Packing, Wishlist, Essentials, Story, Export, Sync to calendar, Duplicate trip, Save as template, the offline map and Delete last (confirmed by the caller).
 */
export function TripOverflowMenu({
  tripId,
  selectedDayId,
  isOwner,
  online,
  onShare,
  sections = false,
  onEdit,
  onQuickSetup,
  onImportPlan,
  onDelete,
  onDuplicate,
  onSaveTemplate,
  onNotifications,
  unread = 0,
  children,
}: {
  tripId: string
  selectedDayId: string | null
  isOwner: boolean
  online: boolean
  onShare: () => void
  /** Phone: also list the section links (the desktop rail has them). */
  sections?: boolean
  /** Shown when set (editors and owners). */
  onEdit?: () => void
  /** Opens Quick setup (places and nights); shown when set (editors and owners). */
  onQuickSetup?: () => void
  /** Opens the Import a plan sheet; shown when set (editors and owners), disabled offline. */
  onImportPlan?: () => void
  /** Shown when set (owner); the caller confirms. */
  onDelete?: () => void
  /** Duplicate trip and Save as template; shown when set, for every role (the sheets explain being offline). */
  onDuplicate?: () => void
  onSaveTemplate?: () => void
  /** Phone Plan header: shown first when set, in place of a bell the slim bar has no room for; `unread` goes on the trigger. */
  onNotifications?: () => void
  unread?: number
  /** The offline map control; shown below the items. */
  children?: ReactNode
}) {
  const { t } = useTranslation('trips')
  const { t: tt } = useTranslation('templates')
  const { t: tc } = useTranslation('calendarSync')
  const { t: te } = useTranslation('essentials')
  const { t: tn } = useTranslation('notifications')
  const viewer = useTrip(tripId).data?.role === 'viewer'
  const downloadFailed = useSyncExternalStore(subscribeTileDownloads, () => tileDownloadFailed(tripId))
  const [syncOpen, setSyncOpen] = useState(false)
  const [open, setOpen] = useState(false)
  const [feedOpen, setFeedOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const hintId = useId()
  const importHintId = useId()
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

  const run = (action: () => void) => {
    setOpen(false)
    action()
  }

  const link = (key: keyof typeof ROUTES) => (
    <Link to={ROUTES[key]} params={{ tripId }} role="menuitem" className="trip-overflow__item" onClick={() => setOpen(false)}>
      {t(`page.${key}`)}
    </Link>
  )

  const essentialsItem = (
    <Link to="/trips/$tripId/essentials" params={{ tripId }} role="menuitem" className="trip-overflow__item" onClick={() => setOpen(false)}>
      {te('menu')}
    </Link>
  )

  const shareItem = isOwner && (
    <>
      <button
        type="button"
        role="menuitem"
        className="trip-overflow__item"
        disabled={!online}
        aria-describedby={online ? undefined : hintId}
        onClick={() => run(onShare)}
      >
        {t('page.share')}
      </button>
      {!online && (
        <p id={hintId} className="trip-overflow__hint">
          {t('page.shareOffline')}
        </p>
      )}
    </>
  )

  const baseLabel = unread > 0 ? t('overflow.triggerUnread', { count: unread }) : t('overflow.trigger')
  const triggerLabel = downloadFailed ? `${baseLabel}, ${t('overflow.offlineFailedSuffix')}` : baseLabel

  return (
    <div className="trip-overflow" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="trip-overflow__trigger"
        aria-label={triggerLabel}
        title={t('overflow.trigger')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <Ellipsis size={20} strokeWidth={2} aria-hidden="true" />
        {unread > 0 && <span className="trip-overflow__badge" aria-hidden="true" />}
        {downloadFailed && <span className="trip-overflow__badge trip-overflow__badge--failed" aria-hidden="true" />}
      </button>
      {downloadFailed && (
        <p role="alert" className="visually-hidden">
          {t('overflow.offlineFailed')}
        </p>
      )}
      {/* The offline map control keeps its download running while the menu is closed. */}
      <div className="trip-overflow__panel" id={panelId} hidden={!open}>
        <div role="menu" aria-label={t('overflow.label')} className="trip-overflow__list" ref={listRef}>
          {open && (
            <>
              {onNotifications && (
                <button type="button" role="menuitem" className="trip-overflow__item" onClick={() => run(onNotifications)}>
                  {tn('title')}
                  {unread > 0 && <span className="trip-overflow__count">{unread > 99 ? '99+' : unread}</span>}
                </button>
              )}
              {sections && link('today')}
              {onEdit && (
                <button type="button" role="menuitem" className="trip-overflow__item" onClick={() => run(onEdit)}>
                  {t('page.edit')}
                </button>
              )}
              {onQuickSetup && (
                <button type="button" role="menuitem" className="trip-overflow__item" onClick={() => run(onQuickSetup)}>
                  {t('page.quickSetup')}
                </button>
              )}
              {onImportPlan && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="trip-overflow__item"
                    disabled={!online}
                    aria-describedby={online ? undefined : importHintId}
                    onClick={() => run(onImportPlan)}
                  >
                    {t('page.importPlan')}
                  </button>
                  {!online && (
                    <p id={importHintId} className="trip-overflow__hint">
                      {t('page.importPlanOffline')}
                    </p>
                  )}
                </>
              )}
              {sections && shareItem}
              {link('members')}
              {!sections && shareItem}
              {sections && link('checklist')}
              {sections && link('wishlist')}
              {essentialsItem}
              {sections && link('story')}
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
              <button type="button" role="menuitem" className="trip-overflow__item" onClick={() => run(() => setSyncOpen(true))}>
                {tc('trip.menuItem')}
              </button>
              {onDuplicate && (
                <button type="button" role="menuitem" className="trip-overflow__item" onClick={() => run(onDuplicate)}>
                  {tt('menu.duplicate')}
                </button>
              )}
              {onSaveTemplate && (
                <button type="button" role="menuitem" className="trip-overflow__item" onClick={() => run(onSaveTemplate)}>
                  {tt('menu.saveAsTemplate')}
                </button>
              )}
            </>
          )}
          {children && (
            <div role="none" className="trip-overflow__offline">
              {children}
            </div>
          )}
          {open && onDelete && (
            <button
              type="button"
              role="menuitem"
              className="trip-overflow__item trip-overflow__item--danger"
              onClick={() => run(onDelete)}
            >
              {t('page.delete')}
            </button>
          )}
        </div>
      </div>
      {syncOpen && <TripCalendarSheet tripId={tripId} viewer={viewer} onClose={() => { setSyncOpen(false); triggerRef.current?.focus() }} />}
      {feedOpen && <CalendarFeedSheet tripId={tripId} onClose={() => { setFeedOpen(false); triggerRef.current?.focus() }} />}
    </div>
  )
}
