import { Outlet, useRouterState } from '@tanstack/react-router'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { resetMapChannel, setPlaceMarkers } from '../assistant/mapChannel'
import { useDesktopLayout } from '../../shared/styles/layout'
import LazyTripMap from '../map/LazyTripMap'
import { StoredMembersSync } from './members/storedMembers'
import { WeatherHolidayInvalidation } from './useWeatherHolidayInvalidation'
import { TripPanelHeader } from './TripPanelHeader'
import { TripRail } from './TripRail'
import { TripMapProvider, type TripMapData } from './TripMapContext'
import { useOverviewMap } from './useOverviewMap'
import './trip-shell.css'

/**
 * Layout of every trip route. Phone: just the routed screen. Desktop (docs/DESIGN.md, "Desktop layout"): the one
 * map (stays mounted across sections), the icon rail and, for every section but Plan and Story, the 400 px panel
 * slot (`data-layout='desktop'`, `.trip-shell__panel`) around the routed screen, under the one shared TripPanelHeader
 * (title, bell, overflow menu; Story gets it as a slim row, Plan's own panel header uses the same menu). Plan is its own panel (TripPage)
 * and hands its markers, routes and inset to the map through TripMapContext; the other sections show the
 * whole-trip overview. Story is full width beside the rail, without map and panel.
 */
export function TripShell({ tripId }: { tripId: string }) {
  const desktop = useDesktopLayout()
  // Leaving the trip: no assistant place markers or proposal preview may outlive it.
  // The shell stays mounted across trips, so the cleanup also runs when tripId changes.
  useEffect(() => resetMapChannel, [tripId])
  // Place markers (an indoor idea from Today, assistant places) belong to the view they were opened in: leaving
  // for another section clears them. Arriving on Plan keeps them (an idea opens the trip map at its day); TripPage clears them when that day is left.
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const onPlan = pathname.replace(/\/+$/, '') === `/trips/${tripId}`
  const lastPath = useRef(pathname)
  useEffect(() => {
    if (lastPath.current === pathname) return
    lastPath.current = pathname
    if (!onPlan) setPlaceMarkers(null)
  }, [pathname, onPlan])
  return (
    <>
      <StoredMembersSync tripId={tripId} />
      <WeatherHolidayInvalidation tripId={tripId} />
      {desktop ? <DesktopShell tripId={tripId} /> : <Outlet />}
    </>
  )
}

const EMPTY_MAP: TripMapData = { markers: [], routes: [], transport: [], inset: { bottom: 0, left: 0 }, fitBbox: null }

/** Runs the overview's live queries (mounted only where the overview is shown) and reports the result to the shell. */
function OverviewSource({ tripId, onData }: { tripId: string; onData: (data: TripMapData) => void }) {
  const data = useOverviewMap(tripId)
  useEffect(() => onData(data), [data, onData])
  return null
}

type Section = 'plan' | 'story' | 'panel'

function DesktopShell({ tripId }: { tripId: string }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const rest = pathname.replace(/\/+$/, '')
  const base = `/trips/${tripId}`
  const section: Section = rest === base ? 'plan' : rest === `${base}/story` ? 'story' : 'panel'

  const [plan, setPlan] = useState<TripMapData | null>(null)
  const owner = useMemo(() => ({ publish: setPlan }), [])
  // The overview is computed only while a non-Plan section shows it; Plan publishes its own data. The last
  // result is kept for the way back (replaced as soon as the source reports again).
  const [overview, setOverview] = useState<{ tripId: string; data: TripMapData } | null>(null)
  const reportOverview = useCallback((data: TripMapData) => setOverview({ tripId, data }), [tripId])
  // The map is covered on the left by the rail and the panel: measure where the covered area ends.
  const dock = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [covered, setCovered] = useState(0)
  const measure = useCallback(() => {
    const edge = Math.max(dock.current?.getBoundingClientRect().right ?? 0, panel.current?.getBoundingClientRect().right ?? 0)
    setCovered(Math.round(edge))
  }, [])
  useLayoutEffect(() => {
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [measure, section])

  // On Plan the map shows only what Plan published: until then it is empty rather than one frame of the overview.
  const shown = section === 'plan' ? (plan ?? EMPTY_MAP) : (overview?.tripId === tripId ? overview.data : EMPTY_MAP)
  // Plan reports its own panel width; the rail (and gaps) sit before it. Others cover rail + panel.
  const inset = useMemo(() => {
    if (section === 'plan' && plan) return { bottom: 0, left: covered + plan.inset.left }
    return { bottom: 0, left: covered }
  }, [section, plan, covered])

  return (
    <TripMapProvider value={owner}>
      {section === 'panel' && <OverviewSource tripId={tripId} onData={reportOverview} />}
      <div className="trip-shell" data-layout="desktop" data-section={section}>
        {section !== 'story' && (
          <LazyTripMap
            markers={shown.markers}
            routes={shown.routes}
            transport={shown.transport}
            inset={inset}
            fitBbox={shown.fitBbox}
            focusBbox={shown.focusBbox}
          />
        )}
        <div className="trip-shell__rail" ref={dock}>
          <TripRail tripId={tripId} />
        </div>
        {section === 'panel' ? (
          <div className="trip-shell__panel" ref={panel}>
            <TripPanelHeader tripId={tripId} />
            <Outlet />
          </div>
        ) : (
          <>
            {section === 'story' && <TripPanelHeader tripId={tripId} story />}
            <Outlet />
          </>
        )}
      </div>
    </TripMapProvider>
  )
}
