import { describe, expect, it } from 'vitest'
import type { Day, Leg, Lodging, OriginLeg, Stop, Trip } from '../trips/api'
import { buildGpx } from './gpx'

const NOW = new Date('2027-05-01T10:00:00Z')

function stop(id: string, day_id: string, position: number, name: string, lon: number, lat: number, notes: string | null = null): Stop {
  return {
    id,
    day_id,
    position,
    place_id: `p-${id}`,
    place: { id: `p-${id}`, name, longitude: lon, latitude: lat, country_code: 'ES', timezone: null },
    kind: 'sight',
    planned_arrival: null,
    planned_departure: null,
    duration_minutes: null,
    notes,
    source: 'manual',
    version: 1,
  }
}

function day(id: string, position: number, stops: Stop[]): Day {
  return { id, trip_id: 't1', position, title: null, notes: null, overnight_stop_id: null, version: 1, stops }
}

function leg(from: string, to: string, geometry: [number, number][] | null): Leg {
  return {
    from_stop_id: from,
    to_stop_id: to,
    status: 'computed',
    mode: 'drive',
    distance_m: 1000,
    duration_s: 600,
    geometry,
    toll_countries: [],
  }
}

const trip = { id: 't1', title: 'Spain & "Portugal" <2027>' } as Trip

const d1 = day('d1', 0, [stop('a', 'd1', 0, 'Café <A>', -3.7, 40.4, "Tom's & Jerry"), stop('b', 'd1', 1, 'B', -3.6, 40.5)])
const d2 = day('d2', 1, [stop('c', 'd2', 0, 'C', -2.0, 41.0), stop('d', 'd2', 1, 'D', -1.0, 42.0)])
const d3 = day('d3', 2, [])
const legs = [
  leg('a', 'b', [[-3.7, 40.4], [-3.65, 40.45], [-3.6, 40.5]]),
  leg('b', 'c', [[-3.6, 40.5], [-2.0, 41.0]]),
  leg('c', 'd', [[-2.0, 41.0], [-1.0, 42.0]]),
]

function parse(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  expect(doc.getElementsByTagName('parsererror')).toHaveLength(0)
  return doc
}

describe('buildGpx', () => {
  it('produces a well-formed GPX 1.1 document', () => {
    const doc = parse(buildGpx(trip, [d1, d2, d3], legs, { now: NOW }))
    const root = doc.documentElement
    expect(root.tagName).toBe('gpx')
    expect(root.getAttribute('version')).toBe('1.1')
    expect(root.getAttribute('creator')).toBeTruthy()
    expect(root.namespaceURI).toBe('http://www.topografix.com/GPX/1/1')
    expect(root.getElementsByTagName('time')[0].textContent).toBe('2027-05-01T10:00:00.000Z')
  })

  it('escapes & < > and quotes in names and notes and round-trips them', () => {
    const xml = buildGpx(trip, [d1], legs, { now: NOW })
    expect(xml).not.toContain('<A>')
    expect(xml).toContain('&amp;')
    const doc = parse(xml)
    expect(doc.getElementsByTagName('metadata')[0].getElementsByTagName('name')[0].textContent).toBe(trip.title)
    const wpt = doc.getElementsByTagName('wpt')[0]
    expect(wpt.getElementsByTagName('name')[0].textContent).toBe('Café <A>')
    expect(wpt.getElementsByTagName('desc')[0].textContent).toBe("Tom's & Jerry")
  })

  it('writes waypoints in day then stop order with lat/lon', () => {
    const doc = parse(buildGpx(trip, [d2, d1], legs, { now: NOW }))
    const wpts = Array.from(doc.getElementsByTagName('wpt'))
    expect(wpts.map((w) => w.getElementsByTagName('name')[0].textContent)).toEqual(['Café <A>', 'B', 'C', 'D'])
    expect(wpts[0].getAttribute('lat')).toBe('40.4')
    expect(wpts[0].getAttribute('lon')).toBe('-3.7')
    expect(wpts[1].getElementsByTagName('desc')).toHaveLength(0)
  })

  it('writes one trk per leg with a trkseg of lon/lat points', () => {
    const doc = parse(buildGpx(trip, [d1, d2], legs, { now: NOW }))
    const trks = Array.from(doc.getElementsByTagName('trk'))
    expect(trks).toHaveLength(3)
    const pts = trks[0].getElementsByTagName('trkpt')
    expect(pts).toHaveLength(3)
    expect(pts[1].getAttribute('lat')).toBe('40.45')
    expect(pts[1].getAttribute('lon')).toBe('-3.65')
    expect(trks[0].getElementsByTagName('trkseg')).toHaveLength(1)
  })

  it('skips legs without geometry', () => {
    const doc = parse(buildGpx(trip, [d1, d2], [leg('a', 'b', null), legs[1], leg('c', 'd', [])], { now: NOW }))
    expect(doc.getElementsByTagName('trk')).toHaveLength(1)
  })

  it('filters to one day: its stops and legs between its own stops', () => {
    const doc = parse(buildGpx(trip, [d1, d2, d3], legs, { dayId: 'd2', now: NOW }))
    expect(Array.from(doc.getElementsByTagName('wpt')).map((w) => w.getElementsByTagName('name')[0].textContent)).toEqual(['C', 'D'])
    expect(doc.getElementsByTagName('trk')).toHaveLength(1)
  })

  it('a day without stops produces no output', () => {
    const doc = parse(buildGpx(trip, [d3], legs, { dayId: 'd3', now: NOW }))
    expect(doc.getElementsByTagName('wpt')).toHaveLength(0)
    expect(doc.getElementsByTagName('trk')).toHaveLength(0)
  })

  it('an empty trip is a valid GPX with no wpt', () => {
    const doc = parse(buildGpx(trip, [], [], { now: NOW }))
    expect(doc.documentElement.tagName).toBe('gpx')
    expect(doc.getElementsByTagName('wpt')).toHaveLength(0)
    expect(doc.getElementsByTagName('trk')).toHaveLength(0)
  })

  it('uses a translated fallback when the trip title or a stop name is empty', () => {
    const d = day('dx', 0, [stop('x', 'dx', 0, '', 1, 2)])
    const doc = parse(buildGpx({ ...trip, title: '' }, [d], [], { now: NOW }))
    expect(doc.getElementsByTagName('metadata')[0].getElementsByTagName('name')[0].textContent).toBe('Trip')
    expect(doc.getElementsByTagName('wpt')[0].getElementsByTagName('name')[0].textContent).toBe('Stop')
  })
})

describe('buildGpx lodgings', () => {
  const lodging = (id: string, name: string, days: Day[]): Lodging => ({
    id,
    trip_id: 't1',
    place_id: `p-${id}`,
    place: { id: `p-${id}`, name, longitude: -4.1, latitude: 40.6, country_code: 'ES', timezone: null },
    booking_id: null,
    notes: null,
    version: 1,
    days,
  })
  const sleepDay = day('n1', 0, [stop('a', 'n1', 0, 'Museum', -3.7, 40.4)])
  const nextDay = day('n2', 1, [])
  const lodgings = [lodging('l1', 'Hotel Sol', [sleepDay]), lodging('l2', 'Camp Mar', [nextDay])]

  it('writes a lodging waypoint per lodging for the whole trip, typed lodging', () => {
    const doc = parse(buildGpx(trip, [sleepDay, nextDay], [], { lodgings, now: NOW }))
    const lodgingWpts = Array.from(doc.getElementsByTagName('wpt')).filter(
      (w) => w.getElementsByTagName('type')[0]?.textContent === 'lodging',
    )
    expect(lodgingWpts.map((w) => w.getElementsByTagName('name')[0].textContent)).toEqual(['Hotel Sol', 'Camp Mar'])
    expect(lodgingWpts[0].getAttribute('lat')).toBe('40.6')
    expect(lodgingWpts[0].getAttribute('lon')).toBe('-4.1')
  })

  it('writes only the lodging of the selected day on a day export', () => {
    const doc = parse(buildGpx(trip, [sleepDay, nextDay], [], { dayId: 'n2', lodgings, now: NOW }))
    const names = Array.from(doc.getElementsByTagName('wpt')).map((w) => w.getElementsByTagName('name')[0].textContent)
    expect(names).toEqual(['Camp Mar'])
  })

  it('writes no lodging waypoint on a day export for a day without a lodging', () => {
    const doc = parse(buildGpx(trip, [sleepDay, nextDay], [], { dayId: 'n1', lodgings: [lodgings[1]], now: NOW }))
    const types = Array.from(doc.getElementsByTagName('type')).map((t) => t.textContent)
    expect(types).not.toContain('lodging')
  })

  it('escapes the lodging name', () => {
    const doc = parse(buildGpx(trip, [sleepDay], [], { lodgings: [lodging('l3', 'Sol & <Mar>', [sleepDay])], now: NOW }))
    const wpts = Array.from(doc.getElementsByTagName('wpt'))
    expect(wpts.at(-1)?.getElementsByTagName('name')[0].textContent).toBe('Sol & <Mar>')
  })
})


describe('buildGpx origin', () => {
  const home = { id: 'home', name: 'Home <Base>', longitude: 8.5, latitude: 47.4, country_code: 'CH', timezone: null }
  const withOrigin = { ...trip, origin: home } as Trip
  const originLegs: OriginLeg[] = [
    { origin_end: 'start', stop_id: 'a', mode: 'drive', distance_m: 5, duration_s: 5, geometry: [[8.5, 47.4], [-3.7, 40.4]] },
    { origin_end: 'end', stop_id: 'd', mode: 'drive', distance_m: 5, duration_s: 5, geometry: [[-1.0, 42.0], [8.5, 47.4]] },
    { origin_end: 'end', stop_id: 'b', mode: 'drive', distance_m: 5, duration_s: 5, geometry: null },
  ]

  it('whole trip: writes a home waypoint and one track per origin leg with geometry', () => {
    const doc = parse(buildGpx(withOrigin, [d1, d2], legs, { originLegs, now: NOW }))
    const wpts = Array.from(doc.getElementsByTagName('wpt'))
    const homeWpt = wpts.filter((w) => w.getElementsByTagName('type')[0]?.textContent === 'home')
    expect(homeWpt).toHaveLength(1)
    expect(homeWpt[0].getElementsByTagName('name')[0].textContent).toBe('Home <Base>')
    expect(homeWpt[0].getAttribute('lat')).toBe('47.4')
    const trks = Array.from(doc.getElementsByTagName('trk'))
    expect(trks).toHaveLength(5)
    expect(trks[3].getElementsByTagName('name')[0].textContent).toBe('Home <Base> → Café <A>')
    expect(trks[3].getElementsByTagName('trkpt')).toHaveLength(2)
    expect(trks[4].getElementsByTagName('name')[0].textContent).toBe('D → Home <Base>')
  })

  it('whole trip: writes the home waypoint even without origin legs', () => {
    const doc = parse(buildGpx(withOrigin, [d1], [], { now: NOW }))
    expect(doc.getElementsByTagName('type')[0].textContent).toBe('home')
  })

  it('day export: only that day origin legs, and the home waypoint only with one', () => {
    const doc = parse(buildGpx(withOrigin, [d1, d2], legs, { dayId: 'd2', originLegs, now: NOW }))
    const trks = Array.from(doc.getElementsByTagName('trk'))
    expect(trks.map((t) => t.getElementsByTagName('name')[0].textContent)).toEqual(['C → D', 'D → Home <Base>'])
    expect(doc.getElementsByTagName('type')[0].textContent).toBe('home')
  })

  it('day export without origin legs has no home waypoint', () => {
    const doc = parse(buildGpx(withOrigin, [d1, d2, d3], legs, { dayId: 'd3', originLegs, now: NOW }))
    expect(doc.getElementsByTagName('wpt')).toHaveLength(0)
    const mid = parse(buildGpx(withOrigin, [d1, d2], legs, { dayId: 'd1', originLegs: [originLegs[1]], now: NOW }))
    expect(mid.getElementsByTagName('type')).toHaveLength(0)
  })

  it('is unchanged for a trip without an origin, even when origin legs are passed', () => {
    const plain = buildGpx(trip, [d1, d2], legs, { now: NOW })
    expect(buildGpx(trip, [d1, d2], legs, { originLegs, now: NOW })).toBe(plain)
    expect(buildGpx({ ...trip, origin: null } as Trip, [d1, d2], legs, { now: NOW })).toBe(plain)
  })
})

describe('buildGpx element order and sanitising', () => {
  it('writes every wpt before the first trk (GPX 1.1 order)', () => {
    const lodging: Lodging = {
      id: 'lo1',
      trip_id: 't1',
      place_id: 'p-lo1',
      place: { id: 'p-lo1', name: 'Hotel Sol', longitude: -4.1, latitude: 40.6, country_code: 'ES', timezone: null },
      booking_id: null,
      notes: null,
      version: 1,
      days: [d1],
    }
    const doc = parse(buildGpx(trip, [d1, d2], legs, { lodgings: [lodging], now: NOW }))
    const children = Array.from(doc.documentElement.children).map((c) => c.localName)
    const lastWpt = children.lastIndexOf('wpt')
    const firstTrk = children.indexOf('trk')
    expect(lastWpt).toBeGreaterThanOrEqual(0)
    expect(firstTrk).toBeGreaterThan(lastWpt)
    expect(children.slice(0, lastWpt + 1)).not.toContain('trk')
  })

  it('strips XML-forbidden control characters from names and notes and still parses', () => {
    const dirty = day('dc', 0, [stop('e', 'dc', 0, 'Plaza\u0001 Mayor', -3.7, 40.4, 'Note\u0008 with\u001F ctrl')])
    const xml = buildGpx(trip, [dirty], [], { now: NOW })
    expect(xml).not.toContain('\u0001')
    expect(xml).not.toContain('\u0008')
    expect(xml).not.toContain('\u001F')
    const doc = parse(xml)
    const wpt = doc.getElementsByTagName('wpt')[0]
    expect(wpt.getElementsByTagName('name')[0].textContent).toBe('Plaza Mayor')
    expect(wpt.getElementsByTagName('desc')[0].textContent).toBe('Note with ctrl')
  })
})
