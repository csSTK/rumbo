import { useSyncExternalStore } from 'react'

/** A point on the map; zoom is optional (the map picks a sensible street-level zoom). */
export interface MapPoint {
  lat: number
  lon: number
  zoom?: number
}

/** A place the assistant mentions, drawn as a marker next to the trip's own stops. */
export interface PlaceMarker {
  id: string
  name: string
  lat: number
  lon: number
}

export interface PreviewAdded {
  lat: number
  lon: number
  name: string
}

export interface PreviewMoved {
  from: { lat: number; lon: number }
  to: { lat: number; lon: number }
}

/** A proposal drawn over the map before the user confirms it. */
export interface MapPreview {
  /** Stops that would be added (ghost markers). */
  added: PreviewAdded[]
  /** Ids of stops that would be removed (their markers fade). */
  removed: string[]
  /** Stops that would move (an arrow from the old to the new place). */
  moved: PreviewMoved[]
  /** Routes that would change, as GeoJSON LineString features or geometries. */
  routes: { type: 'LineString'; coordinates: [number, number][] }[]
}

export interface FlyRequest {
  point: MapPoint
  /** Grows with every flyTo call, so the same point can be flown to twice. */
  seq: number
}

export interface MapChannelState {
  fly: FlyRequest | null
  places: PlaceMarker[] | null
  preview: MapPreview | null
}

const EMPTY: MapChannelState = { fly: null, places: null, preview: null }

let state: MapChannelState = EMPTY
let seq = 0
const listeners = new Set<() => void>()

function set(next: Partial<MapChannelState>) {
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}

/** Subscribe to changes (useSyncExternalStore contract); returns the unsubscribe. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getSnapshot(): MapChannelState {
  return state
}

/** Ask the trip map to move to a point (a jump under reduced motion). */
export function flyTo(point: MapPoint): void {
  seq += 1
  set({ fly: { point, seq } })
}

/** Show these places as markers; `null` or an empty list clears them. */
export function setPlaceMarkers(list: PlaceMarker[] | null): void {
  set({ places: list && list.length > 0 ? list : null })
}

/** Show a proposal preview on the map; `null` clears it. */
export function setPreview(preview: MapPreview | null): void {
  set({ preview })
}

/** Clear markers and preview, and forget the last fly-to (the trip page left). */
export function resetMapChannel(): void {
  set({ ...EMPTY })
}

export function useMapChannel(): MapChannelState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
