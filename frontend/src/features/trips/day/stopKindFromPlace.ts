import type { StopKind } from '../api'
import { POI_STOP_KIND } from '../../pois/api'

/** Stop kind per geocoder/OSM place category (lower case, `_` separated); anything else becomes `other`. */
const KIND_BY_CATEGORY: Record<string, StopKind> = {
  ...POI_STOP_KIND, // POI categories first, so both add paths agree
  museum: 'sight',
  gallery: 'sight',
  attraction: 'sight',
  viewpoint: 'sight',
  monument: 'sight',
  castle: 'sight',
  zoo: 'sight',
  theme_park: 'sight',
  artwork: 'sight',
  place_of_worship: 'sight',
  park: 'sight',
  garden: 'sight',
  nature_reserve: 'sight',
  beach: 'sight',
  restaurant: 'food',
  cafe: 'food',
  bar: 'food',
  pub: 'food',
  fast_food: 'food',
  bakery: 'food',
  biergarten: 'food',
  food_court: 'food',
  ice_cream: 'food',
  camp_site: 'sleep',
  campsite: 'sleep',
  caravan_site: 'sleep',
  hotel: 'sleep',
  hostel: 'sleep',
  guest_house: 'sleep',
  motel: 'sleep',
  apartment: 'sleep',
  fuel: 'fuel',
  gas_station: 'fuel',
  charging_station: 'charging',
  charging: 'charging',
  train_station: 'transport',
  bus_station: 'transport',
  station: 'transport',
  airport: 'transport',
  aerodrome: 'transport',
  ferry_terminal: 'transport',
}

/** The stop kind a searched place becomes when added to a day; unknown or missing categories give `other`. */
export function stopKindFromPlace(place: { category: string | null }): StopKind {
  const key = place.category?.trim().toLowerCase().replace(/[\s-]+/g, '_')
  return (key && KIND_BY_CATEGORY[key]) || 'other'
}
