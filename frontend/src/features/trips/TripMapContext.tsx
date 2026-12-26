import { createContext, useContext } from 'react'
import type { Bbox } from './api'
import type { MapInset, MapMarker, RouteLine } from '../map/TripMap'
import type { TransportLine } from '../map/transportLines'

/** What the Plan screen puts on the shell's map (the props of TripMap). */
export interface TripMapData {
  markers: MapMarker[]
  routes: RouteLine[]
  transport: TransportLine[]
  inset: MapInset
  fitBbox: Bbox | null
  /** The unfolded city's area, fitted even while there are stops (none: the usual framing). */
  focusBbox?: Bbox | null
}

/** Provided by TripShell on desktop, where the shell owns the one map; absent on the phone and outside the shell. */
export interface TripMapOwner {
  /** Hand the map the Plan screen's data; `null` when Plan leaves, so the map falls back to the overview. */
  publish: (data: TripMapData | null) => void
}

const TripMapContext = createContext<TripMapOwner | null>(null)

export const TripMapProvider = TripMapContext.Provider

/** The shell's map owner, or `null` when the screen has to render its own map (phone, tests, standalone). */
export function useTripMapOwner(): TripMapOwner | null {
  return useContext(TripMapContext)
}
