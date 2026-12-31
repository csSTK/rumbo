import { Link } from '@tanstack/react-router'
import { Map as MapIcon, Route, Ticket, Wallet } from 'lucide-react'
import { type ReactNode, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useDesktopLayout } from '../../shared/styles/layout'
import './tab-bar.css'

export type TabId = 'plan' | 'map' | 'budget' | 'bookings'

// Lucide per docs/DESIGN.md: 2px stroke, 20px, decorative (aria-hidden by default).
const icon = (Icon: typeof Route) => <Icon size={20} strokeWidth={2} />

/**
 * Floating dark glass tab bar on trip screens (docs/DESIGN.md), phone layout only.
 * Plan and Map are the day sheet's expanded / peek states: on the trip page they are buttons that
 * report the choice (`onSheetTab`); on Budget and Bookings they link back to the trip page.
 */
export function TabBar({
  tripId,
  active,
  onSheetTab,
}: {
  tripId: string
  /** Null on trip screens that are not one of the tabs (e.g. the packing list). */
  active: TabId | null
  onSheetTab?: (tab: 'plan' | 'map') => void
}) {
  const desktop = useDesktopLayout()
  const { t } = useTranslation('trips')
  // Floating UI outside the trip screens (the update toast) reads this marker to clear the bar.
  useEffect(() => {
    if (desktop) return
    const root = document.documentElement
    root.setAttribute('data-has-tab-bar', '')
    return () => root.removeAttribute('data-has-tab-bar')
  }, [desktop])
  if (desktop) return null

  const current = (tab: TabId) => (active === tab ? ('page' as const) : undefined)

  function sheetTab(tab: 'plan' | 'map', label: string, glyph: ReactNode) {
    if (onSheetTab) {
      return (
        <button type="button" className="tab-bar__tab" aria-current={current(tab)} onClick={() => onSheetTab(tab)}>
          {glyph}
          {label}
        </button>
      )
    }
    return (
      <Link
        to="/trips/$tripId"
        params={{ tripId }}
        search={{ overview: true, ...(tab === 'map' ? { view: 'map' as const } : {}) }}
        className="tab-bar__tab"
        aria-current={current(tab)}
      >
        {glyph}
        {label}
      </Link>
    )
  }

  return (
    <nav className="tab-bar" aria-label={t('tabBar.label')}>
      {sheetTab('plan', t('tabBar.plan'), icon(Route))}
      {sheetTab('map', t('tabBar.map'), icon(MapIcon))}
      <Link to="/trips/$tripId/budget" params={{ tripId }} className="tab-bar__tab" aria-current={current('budget')}>
        {icon(Wallet)}
        {t('tabBar.budget')}
      </Link>
      <Link
        to="/trips/$tripId/bookings"
        params={{ tripId }}
        className="tab-bar__tab"
        aria-current={current('bookings')}
      >
        {icon(Ticket)}
        {t('tabBar.bookings')}
      </Link>
    </nav>
  )
}
