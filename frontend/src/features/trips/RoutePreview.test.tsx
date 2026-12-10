import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../shared/offline/db'
import { RoutePreview, RoutePreviewView } from './RoutePreview'
import { seedItinerary, type SeedDay, type SeedStop } from './testSeed'

const stop = (id: string, position: number, lng: number, lat: number): SeedStop => ({
  id,
  position,
  place_id: `p-${id}`,
  place: { id: `p-${id}`, name: id, longitude: lng, latitude: lat, country_code: 'PT' },
  kind: 'other',
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: 'manual',
  version: 1,
})

const day = (id: string, position: number, stops: SeedStop[]): SeedDay => ({
  id,
  trip_id: 't1',
  position,
  title: null,
  notes: null,
  overnight_stop_id: null,
  version: 1,
  stops,
})

const trip = { id: 't1', title: 'Trip' }

const colorLiteral = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i
const routePreviewCss = readFileSync(join(process.cwd(), 'src/features/trips/route-preview.css'), 'utf8')

beforeEach(async () => {
  await db.clearAll()
})

describe('RoutePreviewView', () => {
  it('draws a line through the points with start and destination markers', () => {
    const { container } = render(<RoutePreviewView coordinates={[[0, 0], [1, 1], [2, 0]]} />)
    const svg = container.querySelector('svg')!
    expect(svg.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(svg.querySelectorAll('polyline')).toHaveLength(1)
    expect(svg.querySelector('polyline')!.getAttribute('points')!.trim().split(/\s+/)).toHaveLength(3)
    expect(svg.querySelector('.route-preview__start')).not.toBeNull()
    expect(svg.querySelector('.route-preview__end')).not.toBeNull()
  })

  it.each([[[]], [[[1, 1]]]] as [[number, number][]][])('shows a calm placeholder for %j points', (coords) => {
    const { container } = render(<RoutePreviewView coordinates={coords} />)
    expect(container.querySelector('polyline')).toBeNull()
    expect(container.querySelector('.route-preview--empty')).not.toBeNull()
    expect(container.querySelector('[aria-hidden="true"]')).not.toBeNull()
  })

  it('uses no hardcoded colors', () => {
    const { container } = render(<RoutePreviewView coordinates={[[0, 0], [1, 1]]} />)
    expect(container.innerHTML).not.toMatch(colorLiteral)
  })

  it('uses no hardcoded colors in route-preview.css', () => {
    expect(routePreviewCss).not.toMatch(colorLiteral)
  })

  it('the color literal guard catches hex, rgb and hsl values', () => {
    expect('fill: #fff;').toMatch(colorLiteral)
    expect('fill: #a1b2c3;').toMatch(colorLiteral)
    expect('fill: rgb(1, 2, 3);').toMatch(colorLiteral)
    expect('fill: rgba(1, 2, 3, .5);').toMatch(colorLiteral)
    expect('fill: hsl(0 0% 0%);').toMatch(colorLiteral)
    expect('fill: var(--color-accent);').not.toMatch(colorLiteral)
  })
})

describe('RoutePreview', () => {
  it('reads stops from the local store in day then position order', async () => {
    await seedItinerary(trip, 'owner', [
      day('d2', 2, [stop('c', 1, 3, 3)]),
      day('d1', 1, [stop('b', 2, 2, 2), stop('a', 1, 1, 1)]),
    ])
    const { container } = render(<RoutePreview tripId="t1" />)
    await waitFor(() => expect(container.querySelector('polyline')).not.toBeNull())
    const pts = container.querySelector('polyline')!.getAttribute('points')!.trim().split(/\s+/)
    expect(pts).toHaveLength(3)
    const xs = pts.map((p) => Number(p.split(',')[0]))
    expect(xs[0]).toBeLessThan(xs[1])
    expect(xs[1]).toBeLessThan(xs[2])
  })

  it('shows the placeholder for a trip with one stop', async () => {
    await seedItinerary(trip, 'owner', [day('d1', 1, [stop('a', 1, 1, 1)])])
    const { container } = render(<RoutePreview tripId="t1" />)
    await waitFor(() => expect(container.querySelector('.route-preview--empty')).not.toBeNull())
    expect(screen.queryByRole('img')).toBeNull()
  })
})
