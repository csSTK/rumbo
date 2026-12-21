import type { ReactNode } from 'react'
import { useDesktopLayout } from '../../shared/styles/layout'
import { NotificationBell } from '../notifications/NotificationBell'
import './trip-backbar.css'

/**
 * Phone: the back link of a trip section (Today, Bookings, Budget, Packing, Wishlist, Essentials, Members, Story) with
 * the notification bell at the end of the same row. These screens have no title bar, so the bell has room here;
 * the Plan header (back, title, overflow) shows the unread count on its overflow button instead.
 */
export function TripBackBar({ children }: { children: ReactNode }) {
  // Desktop: the shared panel header (TripShell) carries the bell.
  if (useDesktopLayout()) return <>{children}</>
  return (
    <div className="trip-backbar">
      {children}
      <NotificationBell inline />
    </div>
  )
}
