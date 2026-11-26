import { Link, useRouterState } from '@tanstack/react-router'
import { Backpack, BookOpen, Bookmark, CalendarCheck, LayoutGrid, Route, Ticket, Wallet } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useDesktopLayout } from '../../shared/styles/layout'
import './trip-rail.css'

type Section = 'plan' | 'today' | 'bookings' | 'budget' | 'checklist' | 'wishlist' | 'story'

// Lucide per docs/DESIGN.md: 2px stroke, 20px, decorative (aria-hidden by default).
const glyph = (Icon: typeof Route) => <Icon size={20} strokeWidth={2} />

/** Rail item for a pathname; bookings/new and bookings/$id count as Bookings, others (members) as none. */
function sectionOf(pathname: string, tripId: string): Section | null {
  const base = `/trips/${tripId}`
  const rest = pathname.replace(/\/+$/, '')
  if (rest === base) return 'plan'
  if (!rest.startsWith(`${base}/`)) return null
  const first = rest.slice(base.length + 1).split('/')[0]
  return ['today', 'bookings', 'budget', 'checklist', 'wishlist', 'story'].includes(first) ? (first as Section) : null
}

/**
 * Slim vertical glass icon rail left of the side panel on trip screens (docs/DESIGN.md, "Desktop
 * layout"). Desktop layout only; the active item follows the current route.
 */
export function TripRail({ tripId }: { tripId: string }) {
  const desktop = useDesktopLayout()
  const { t } = useTranslation('trips')
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  if (!desktop) return null

  const active = sectionOf(pathname, tripId)
  const current = (s: Section) => (active === s ? ('page' as const) : undefined)
  const item = (label: string, icon: ReactNode) => (
    <>
      {icon}
      <span>{label}</span>
    </>
  )

  return (
    <nav className="trip-rail" aria-label={t('rail.label')}>
      <Link to="/" className="trip-rail__item" activeOptions={{ exact: true }}>
        {item(t('rail.allTrips'), glyph(LayoutGrid))}
      </Link>
      <hr className="trip-rail__divider" />
      <Link
        to="/trips/$tripId"
        params={{ tripId }}
        className="trip-rail__item"
        // Like the phone tab bar: Plan must not re-trigger the Today auto-open during the trip dates.
        search={{ overview: true }}
        activeOptions={{ exact: true, includeSearch: false }}
        aria-current={current('plan')}
      >
        {item(t('rail.plan'), glyph(Route))}
      </Link>
      <Link to="/trips/$tripId/today" params={{ tripId }} className="trip-rail__item" aria-current={current('today')}>
        {item(t('rail.today'), glyph(CalendarCheck))}
      </Link>
      <Link
        to="/trips/$tripId/bookings"
        params={{ tripId }}
        className="trip-rail__item"
        aria-current={current('bookings')}
      >
        {item(t('rail.bookings'), glyph(Ticket))}
      </Link>
      <Link to="/trips/$tripId/budget" params={{ tripId }} className="trip-rail__item" aria-current={current('budget')}>
        {item(t('rail.budget'), glyph(Wallet))}
      </Link>
      <Link
        to="/trips/$tripId/checklist"
        params={{ tripId }}
        className="trip-rail__item"
        aria-current={current('checklist')}
      >
        {item(t('rail.packing'), glyph(Backpack))}
      </Link>
      <Link
        to="/trips/$tripId/wishlist"
        params={{ tripId }}
        className="trip-rail__item"
        aria-current={current('wishlist')}
      >
        {item(t('rail.wishlist'), glyph(Bookmark))}
      </Link>
      <Link to="/trips/$tripId/story" params={{ tripId }} className="trip-rail__item" aria-current={current('story')}>
        {item(t('rail.story'), glyph(BookOpen))}
      </Link>
    </nav>
  )
}
