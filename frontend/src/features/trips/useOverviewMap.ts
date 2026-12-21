import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { useTransportLines } from '../map/useTransportLines'
import { withPlaceholderLegs } from './day/stats'
import { cityFitBbox } from './cityFit'
import { useDays, useLegs, useOriginLegs, useStays, useTrip } from './hooks'
import { readLodgings } from './local'
import { useWishlist } from '../wishlist/hooks'
import { wishlistMarkers } from '../wishlist/wishlistMarkers'
import { NO_LEGS, markersFor, routesFor } from './mapData'
import { lodgingMarkers, mergeMarkers, stayMarkers } from './mergeMarkers'
import { homeMarkers, originRoutes } from './originRoutes'
import type { TripMapData } from './TripMapContext'

const NO_INSET = { bottom: 0, left: 0 }

/** The whole-trip map (all stops, routes, transport, stays, lodgings, home pin) from the local store; works offline. */
export function useOverviewMap(tripId: string): TripMapData {
  const { i18n } = useTranslation()
  const { data: trip } = useTrip(tripId)
  const days = useDays(tripId)
  const stays = useStays(tripId)
  const lodgings = useLive(() => readLodgings(db, tripId), [tripId])
  const wishlist = useWishlist(tripId)
  const syncedLegs = useLegs(tripId)
  const originLegs = useOriginLegs(tripId)
  const transport = useTransportLines(tripId, trip, null)
  const origin = trip?.origin ?? null
  const legs = useMemo(
    () =>
      days && syncedLegs
        ? withPlaceholderLegs(days, syncedLegs, trip?.vehicle_profile != null || trip?.travel_style === 'city_trip', trip?.travel_style === 'city_trip')
        : NO_LEGS,
    [days, syncedLegs, trip?.vehicle_profile, trip?.travel_style],
  )
  const routes = useMemo(
    () => (days ? [...routesFor(days, null, legs), ...originRoutes(days, null, originLegs ?? [], origin)] : []),
    [days, legs, originLegs, origin],
  )
  const markers = useMemo(
    () =>
      mergeMarkers(
        wishlist ? wishlistMarkers(wishlist) : [],
        stays ? stayMarkers(stays) : [],
        lodgings ? lodgingMarkers(lodgings) : [],
        days ? homeMarkers(origin, null, originLegs ?? []) : [],
        days ? markersFor(days, null) : [],
        [],
        [],
        [],
        [],
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- marker names follow the active language
    [wishlist, stays, lodgings, days, origin, originLegs, i18n.language],
  )
  const fitBbox = useMemo(
    () => (trip ? cityFitBbox(trip.travel_style, stays ?? [], null, trip.destination) : null),
    [trip, stays],
  )
  return useMemo(() => ({ markers, routes, transport, inset: NO_INSET, fitBbox }), [markers, routes, transport, fitBbox])
}
