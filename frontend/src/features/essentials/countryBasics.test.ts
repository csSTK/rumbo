import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COUNTRY_BASICS, countryBasics } from './countryBasics'

// Vitest runs from frontend/.
const zoneSource = readFileSync(resolve(process.cwd(), '../backend/src/rumbo/integrations/zone_countries.py'), 'utf8')

function backendCodes(): string[] {
  return [...new Set([...zoneSource.matchAll(/":\s*"([A-Z]{2})"/g)].map((m) => m[1]))].sort()
}

const currencies: Set<string> | null =
  typeof Intl.supportedValuesOf === 'function' ? new Set(Intl.supportedValuesOf('currency')) : null

describe('country basics table', () => {
  it('reads the codes of the backend zone table', () => {
    expect(backendCodes().length).toBeGreaterThan(200)
  })

  it('has a row for every country code the backend resolver can return except ZZ', () => {
    const missing = backendCodes().filter((code) => code !== 'ZZ' && !COUNTRY_BASICS[code])
    expect(missing).toEqual([])
  })

  it('has a row for Kosovo, which the backend resolver overrides by bounding box', () => {
    expect(countryBasics('XK')).not.toBeNull()
  })

  it.each(Object.entries(COUNTRY_BASICS))('%s passes the row schema', (code, row) => {
    expect(code).toMatch(/^[A-Z]{2}$/)
    expect(row.plugs.length).toBeGreaterThan(0)
    for (const plug of row.plugs) expect(plug).toMatch(/^[A-O]$/)
    expect(new Set(row.plugs).size).toBe(row.plugs.length)
    expect(row.voltage).toBeGreaterThanOrEqual(100)
    expect(row.voltage).toBeLessThanOrEqual(240)
    expect(row.emergency.length).toBeGreaterThan(0)
    for (const entry of row.emergency) {
      expect(['general', 'police', 'ambulance', 'fire']).toContain(entry.kind)
      expect(entry.number).toMatch(/^\d+$/)
    }
    expect(new Set(row.emergency.map((e) => e.kind)).size).toBe(row.emergency.length)
    expect(['left', 'right']).toContain(row.driving)
    expect(row.currency).toMatch(/^[A-Z]{3}$/)
    if (currencies) expect(currencies.has(row.currency), `${row.currency} is an ISO 4217 code`).toBe(true)
    expect(['none', 'round_up', '5_10', '10_15', '15_20']).toContain(row.tipping)
    expect(row.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const date = new Date(`${row.as_of}T00:00:00Z`)
    expect(Number.isNaN(date.getTime())).toBe(false)
    expect(date.toISOString().slice(0, 10)).toBe(row.as_of)
    expect(date.getTime()).toBeLessThanOrEqual(Date.now())
    expect(row.source.trim()).not.toBe('')
  })
})

describe('countryBasics', () => {
  it('returns the row of a known country, case-insensitively', () => {
    expect(countryBasics('PT')?.currency).toBe('EUR')
    expect(countryBasics('jp')?.driving).toBe('left')
    expect(countryBasics('US')?.tipping).toBe('15_20')
  })

  it.each([['unknown', 'QQ'], ['ZZ', 'ZZ'], ['empty', ''], ['null', null], ['undefined', undefined]])(
    'returns null for %s',
    (_name, code) => {
      expect(countryBasics(code)).toBeNull()
    },
  )

  it('does not resolve inherited object keys', () => {
    expect(countryBasics('constructor')).toBeNull()
  })
})
