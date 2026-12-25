import { describe, expect, it } from 'vitest'
import { MAX_TILES, planCorridor } from '../map/tiles'
import type { Day, Leg } from './api'
import { corridorRoutes, markersFor, routesFor } from './mapData'
import { withPlaceholderLegs } from './day/stats'

function stop(id: string, name: string, lng: number, lat: number) {
  return { id, place: { name, longitude: lng, latitude: lat } }
}

function day(id: string, stops: ReturnType<typeof stop>[]): Day {
  return { id, trip_id: 't', position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops } as unknown as Day
}

const london = stop('s1', 'London', -0.1276, 51.5072)
const boston = stop('s2', 'Boston', -71.0589, 42.3601)
const cambridge = stop('s3', 'Cambridge', 0.1218, 52.2053)

function computed(from: string, to: string, geometry: [number, number][]): Leg {
  return { from_stop_id: from, to_stop_id: to, status: 'computed', mode: 'driving', distance_m: 1000, duration_s: 60, geometry, toll_countries: [] } as unknown as Leg
}

describe('corridorRoutes', () => {
  it('is not over the cap for a road trip with an unroutable London to Boston leg', () => {
    const days = [day('d1', [london]), day('d2', [boston])]
    const legs = withPlaceholderLegs(days, [], true)
    const plan = planCorridor(corridorRoutes(routesFor(days, null, legs)).map((r) => r.coordinates), markersFor(days, null).map((m) => m.lngLat))
    expect(plan.overCap).toBe(false)
    expect(plan.tiles.length).toBeLessThan(MAX_TILES)
  })

  it('still covers the geometry of a routed leg', () => {
    const geometry: [number, number][] = [[-0.1276, 51.5072], [0.0, 51.9], [0.1218, 52.2053]]
    const days = [day('d1', [london]), day('d2', [cambridge])]
    const legs = withPlaceholderLegs(days, [computed('s1', 's3', geometry)], true)
    const lines = corridorRoutes(routesFor(days, null, legs))
    expect(lines.map((r) => r.coordinates)).toEqual([geometry])
  })
})
