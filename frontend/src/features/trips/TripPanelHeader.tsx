import { NotificationBell } from '../notifications/NotificationBell'
import { useTrip } from './hooks'
import { TripHeaderMenu } from './TripHeaderMenu'
import './trip-panel-header.css'

/**
 * The shared desktop header of every trip section but Plan (docs/DESIGN.md, "Desktop layout"): trip title, the
 * notification bell and the overflow menu. Mounted once by TripShell above the routed screen (in the panel slot, or
 * as a slim bar on Story), so no section page renders its own copy. Plan's own panel header uses the same menu
 * and bell.
 */
export function TripPanelHeader({ tripId, story = false }: { tripId: string; story?: boolean }) {
  const trip = useTrip(tripId).data
  if (!trip) return null
  return (
    <header className={story ? 'trip-panel-header trip-panel-header--story' : 'trip-panel-header'}>
      {/* Story: the cover below carries the title. */}
      <p className="trip-panel-header__title">{story ? null : trip.title}</p>
      <NotificationBell inline />
      <TripHeaderMenu tripId={tripId} />
    </header>
  )
}
