import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sunTimes } from './sunTimes'

interface Case {
  name: string
  lat: number
  lon: number
  date: string
  zone: string
  sunrise: string | null
  sunset: string | null
  polar: 'day' | 'night' | null
}

// The fixture is shared with the backend suite: a changed fixture changes both.
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), '../backend/tests/planner/sun_reference.json'), 'utf8'),
) as { cases: Case[] }

function localParts(ms: number, zone: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = (type: string) => parts.find((p) => p.type === type)!.value
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  }
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function diff(a: number, b: number): number {
  const d = Math.abs(a - b)
  return Math.min(d, 1440 - d)
}

describe('sunTimes', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('has reference cases', () => {
    expect(fixture.cases.length).toBeGreaterThan(5)
  })

  for (const c of fixture.cases) {
    it(`matches the reference for ${c.name}`, () => {
      const result = sunTimes(c.lat, c.lon, c.date, c.zone)
      expect(result.polar).toBe(c.polar)
      if (c.sunrise === null || c.sunset === null) {
        expect(result.sunrise).toBeNull()
        expect(result.sunset).toBeNull()
        return
      }
      expect(result.sunrise).not.toBeNull()
      expect(result.sunset).not.toBeNull()
      const rise = localParts(result.sunrise!, c.zone)
      const set = localParts(result.sunset!, c.zone)
      expect(diff(rise.minutes, toMinutes(c.sunrise))).toBeLessThanOrEqual(1)
      expect(diff(set.minutes, toMinutes(c.sunset))).toBeLessThanOrEqual(1)
      // Both events fall on the requested LOCAL date.
      expect(rise.date).toBe(c.date)
      expect(set.date).toBe(c.date)
    })
  }

  it('reports polar day and night for Tromso', () => {
    expect(sunTimes(69.649, 18.956, '2026-06-21', 'Europe/Oslo').polar).toBe('day')
    expect(sunTimes(69.649, 18.956, '2026-12-21', 'Europe/Oslo').polar).toBe('night')
  })

  it('returns times on the requested local date in Kiritimati', () => {
    const result = sunTimes(1.87, -157.36, '2026-01-15', 'Pacific/Kiritimati')
    expect(localParts(result.sunrise!, 'Pacific/Kiritimati').date).toBe('2026-01-15')
    expect(localParts(result.sunset!, 'Pacific/Kiritimati').date).toBe('2026-01-15')
  })

  it('falls back to the device zone for an unknown zone', () => {
    const result = sunTimes(48.137, 11.575, '2026-06-21', 'Not/AZone')
    expect(result.sunrise).not.toBeNull()
    expect(result.sunset!).toBeGreaterThan(result.sunrise!)
  })

  it('makes no network call', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    sunTimes(48.137, 11.575, '2026-06-21', 'Europe/Berlin')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
