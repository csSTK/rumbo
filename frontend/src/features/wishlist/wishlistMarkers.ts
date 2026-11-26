import type { MapMarker } from '../map/TripMap'
import type { Day } from '../trips/api'
import type { WishlistItem } from './api'

/**
 * One map pin per saved place (id `wish-<item id>`, so it never clashes with a stop, stay or place id).
 * `onSelect` makes the pins tappable (the card with the actions); without it they are plain pins.
 */
export function wishlistMarkers(items: WishlistItem[], onSelect?: (itemId: string) => void): MapMarker[] {
  return items.flatMap((item): MapMarker[] =>
    item.place
      ? [
          {
            id: `wish-${item.id}`,
            name: item.place.name,
            lngLat: [item.place.longitude, item.place.latitude],
            destination: false,
            wish: true,
            ...(onSelect ? { onSelect: () => onSelect(item.id) } : {}),
          },
        ]
      : [],
  )
}

/** Day number (1-based, trip order) of the first day with a live stop at the item's place; items not planned are absent. */
export function wishlistDayNumbers(items: WishlistItem[], days: Day[]): Map<string, number> {
  const result = new Map<string, number>()
  for (const item of items) {
    const index = days.findIndex((d) => d.stops.some((s) => s.place_id === item.place_id))
    if (index >= 0) result.set(item.id, index + 1)
  }
  return result
}
