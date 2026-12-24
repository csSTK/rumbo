import { useQuery } from '@tanstack/react-query'
import { useMemo, useRef, useState } from 'react'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { notificationsQuery } from '../notifications/api'
import { NotificationsSheet } from '../notifications/NotificationsSheet'
import { ShareDialog } from '../sharing/ShareDialog'
import { NewTripFromSourceSheet } from '../templates/NewTripFromSourceSheet'
import { SaveTemplateSheet } from '../templates/SaveTemplateSheet'
import { useDays, useLegs, useTrip } from './hooks'
import { NO_LEGS, corridorRoutes, markersFor, routesFor } from './mapData'
import { OfflineMapControl } from './OfflineMapControl'
import { withPlaceholderLegs } from './day/stats'
import { TripOverflowMenu } from './TripOverflowMenu'

/**
 * The trip overflow menu with everything it opens: the Share sheet, Duplicate trip, Save as template, the
 * notification list (phone Plan header) and the offline map control. One component for every trip header (the Plan
 * header on phone and desktop, the shared panel header of the other desktop sections), so each section reaches the
 * same actions. Focus returns to the menu button when one of these sheets closes. Plan-only actions (Edit, Quick
 * setup, Import a plan, Delete) come from the caller.
 */
export function TripHeaderMenu({
  tripId,
  selectedDayId = null,
  sections = false,
  notifications = false,
  onEdit,
  onQuickSetup,
  onImportPlan,
  onDelete,
}: {
  tripId: string
  selectedDayId?: string | null
  /** Phone: also list the section links. */
  sections?: boolean
  /** Phone Plan header: Notifications as the first entry and the unread count on the button (no room for a bell). */
  notifications?: boolean
  onEdit?: () => void
  onQuickSetup?: () => void
  onImportPlan?: () => void
  onDelete?: () => void
}) {
  const online = useOnlineStatus()
  const trip = useTrip(tripId).data
  const days = useDays(tripId)
  const syncedLegs = useLegs(tripId)
  const [shareOpen, setShareOpen] = useState(false)
  const [duplicateOpen, setDuplicateOpen] = useState(false)
  const [templateOpen, setTemplateOpen] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  // The same query as every bell: one request, the stored list offline.
  const unread = useQuery({ ...notificationsQuery(), enabled: notifications }).data?.unread_count ?? 0

  // The offline corridor covers the whole trip, whichever day is selected.
  const legs = useMemo(
    () =>
      days && syncedLegs
        ? withPlaceholderLegs(days, syncedLegs, trip?.vehicle_profile != null || trip?.travel_style === 'city_trip', trip?.travel_style === 'city_trip')
        : NO_LEGS,
    [days, syncedLegs, trip?.vehicle_profile, trip?.travel_style],
  )
  const routes = useMemo(() => (days ? corridorRoutes(routesFor(days, null, legs)) : []), [days, legs])
  const points = useMemo(() => (days ? markersFor(days, null).map((m) => m.lngLat) : []), [days])

  if (!trip) return null
  const editor = trip.role !== 'viewer'
  const closed = (close: () => void) => () => {
    close()
    root.current?.querySelector<HTMLElement>('.trip-overflow__trigger')?.focus()
  }

  return (
    <div className="trip-header-menu" ref={root}>
      <TripOverflowMenu
        tripId={tripId}
        selectedDayId={selectedDayId}
        isOwner={trip.role === 'owner'}
        online={online}
        onShare={() => setShareOpen(true)}
        onDuplicate={() => setDuplicateOpen(true)}
        onSaveTemplate={() => setTemplateOpen(true)}
        sections={sections}
        onEdit={editor ? onEdit : undefined}
        onQuickSetup={editor ? onQuickSetup : undefined}
        onImportPlan={editor ? onImportPlan : undefined}
        onDelete={trip.role === 'owner' ? onDelete : undefined}
        onNotifications={notifications ? () => setNotificationsOpen(true) : undefined}
        unread={notifications ? unread : 0}
      >
        <OfflineMapControl tripId={tripId} routes={routes} points={points} ready={days !== undefined && syncedLegs !== undefined} />
      </TripOverflowMenu>
      {shareOpen && (
        <ShareDialog tripId={tripId} hasOrigin={trip.origin_place_id != null} onClose={closed(() => setShareOpen(false))} />
      )}
      {duplicateOpen && (
        <NewTripFromSourceSheet source={{ kind: 'trip', id: tripId, title: trip.title }} onClose={closed(() => setDuplicateOpen(false))} />
      )}
      {templateOpen && (
        <SaveTemplateSheet tripId={tripId} tripTitle={trip.title} onClose={closed(() => setTemplateOpen(false))} />
      )}
      {notificationsOpen && <NotificationsSheet onClose={closed(() => setNotificationsOpen(false))} />}
    </div>
  )
}
