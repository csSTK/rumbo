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
    for (const entry of row.emergency) {
      expect(['general', 'police', 'ambulance', 'fire']).toContain(entry.kind)
      expect(entry.number).toMatch(/^\+?\d+$/)
      if (entry.display) expect(entry.display.replaceAll(' ', '')).toBe(entry.number)
    }
    expect(new Set(row.emergency.map((e) => `${e.kind}:${e.number}`)).size).toBe(row.emergency.length)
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

describe('verified corrections (rumbo-11y.266)', () => {
  it('drives on the left on Norfolk Island and Kiribati, on the right in the British Indian Ocean Territory', () => {
    expect(countryBasics('NF')?.driving).toBe('left')
    expect(countryBasics('KI')?.driving).toBe('left')
    expect(countryBasics('IO')?.driving).toBe('right')
  })

  const byKind = (code: string) => {
    const out: Record<string, string[]> = {}
    for (const e of countryBasics(code)?.emergency ?? []) (out[e.kind] ??= []).push(e.number)
    return out
  }

  it('uses the government-listed emergency numbers of corrected rows', () => {
    expect(byKind('GT')).toEqual({ police: ['110'], ambulance: ['122', '123'], fire: ['122', '123'] })
    expect(byKind('HT')).toEqual({ police: ['122'], ambulance: ['116'], fire: ['115'] })
    expect(byKind('NR')).toEqual({ police: ['110'], ambulance: ['111'], fire: ['112'] })
    expect(byKind('TO')).toEqual({ general: ['911'], police: ['922'], ambulance: ['933'], fire: ['999'] })
    expect(byKind('MW')).toEqual({ police: ['990', '997'], ambulance: ['998'], fire: ['999'] })
    expect(byKind('LC')).toEqual({ general: ['911'] })
  })

  it('keeps the numbers the FCDO gives for DR Congo, Liberia, Congo, Lesotho, Zimbabwe and the Indian Ocean Territory', () => {
    expect(byKind('CD')).toEqual({ police: ['112'], fire: ['118'] })
    expect(countryBasics('LR')?.emergency).toContainEqual({
      kind: 'police',
      number: '+231770800911',
      display: '+231 770 800 911',
    })
    expect(countryBasics('CG')?.emergency).toEqual([
      { kind: 'police', number: '+242066654804', display: '+242 06 665 4804' },
    ])
    expect(byKind('LS').general).toEqual(['112'])
    expect(byKind('ZW').general).toEqual(expect.arrayContaining(['112', '114']))
    expect(countryBasics('IO')?.emergency).toEqual([
      { kind: 'police', number: '+2463702938', display: '+246 370 29 38' },
    ])
  })

  it('takes AT and SH from the FCDO headings without "in"', () => {
    expect(byKind('AT')).toEqual({ general: ['112'], police: ['133'], ambulance: ['144'], fire: ['122'] })
    expect(countryBasics('AT')?.source).not.toContain('Wikipedia only')
    expect(countryBasics('AT')?.as_of).toBe('2026-12-20')
    expect(byKind('SH')).toEqual({ general: ['999'], ambulance: ['5000'], police: ['5111'] })
  })

  it('says in the source note which numbers only Wikipedia gives', () => {
    expect(countryBasics('LS')?.source).toContain('emergency numbers from Wikipedia only')
    expect(countryBasics('ZW')?.source).toContain('Wikipedia only')
    expect(countryBasics('PT')?.source).not.toContain('Wikipedia only')
    expect(countryBasics('PN')?.source).toContain('no emergency number shown')
  })

  it('shows no emergency number where no source publishes one instead of a guessed 112', () => {
    for (const code of ['AQ', 'SS', 'PN', 'TF', 'GN', 'GM', 'NF', 'SJ', 'UM', 'CC', 'KP']) {
      expect(countryBasics(code)?.emergency, code).toEqual([])
    }
  })

  it('dates a fully checked row 2026-12-20 and a row with unverified fields with the earlier date', () => {
    expect(countryBasics('GT')?.as_of).toBe('2026-12-20')
    expect(countryBasics('PT')?.as_of).toBe('2026-12-20')
    expect(countryBasics('PT')?.source).not.toContain('not verified')
    expect(countryBasics('AQ')?.as_of).toBe('2026-12-01')
    expect(countryBasics('AQ')?.source).toContain('not verified')
    expect(countryBasics('LS')?.as_of).toBe('2026-12-01')
  })

  it('uses the IEC plug letters of corrected rows', () => {
    expect(countryBasics('AR')?.plugs).toEqual(['I'])
    expect(countryBasics('BE')?.plugs).toEqual(['C', 'E'])
    expect(countryBasics('IL')?.plugs).toEqual(['H'])
  })
})
