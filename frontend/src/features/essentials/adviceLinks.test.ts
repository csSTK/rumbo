import { describe, expect, it } from 'vitest'
import { adviceUrl } from './adviceLinks'

describe('adviceUrl', () => {
  it('links the UK advice page in English', () => {
    expect(adviceUrl('TH', 'en')).toBe('https://www.gov.uk/foreign-travel-advice/thailand')
  })

  it('links the Auswaertiges Amt page in German', () => {
    expect(adviceUrl('TH', 'de')).toBe('https://www.auswaertiges-amt.de/de/service/laender/thailand-node')
    expect(adviceUrl('ES', 'de')).toBe('https://www.auswaertiges-amt.de/de/service/laender/spanien-node')
  })

  it('knows the special-case slugs', () => {
    expect(adviceUrl('US', 'en')).toBe('https://www.gov.uk/foreign-travel-advice/usa')
    expect(adviceUrl('US', 'de')).toBe('https://www.auswaertiges-amt.de/de/service/laender/usa-node')
    expect(adviceUrl('CI', 'en')).toBe('https://www.gov.uk/foreign-travel-advice/cote-d-ivoire')
    expect(adviceUrl('CI', 'de')).toBe('https://www.auswaertiges-amt.de/de/service/laender/cotedivoire-node')
  })

  it('uses the current gov.uk slugs for Myanmar and Czechia and has no own-country pages', () => {
    expect(adviceUrl('MM', 'en')).toBe('https://www.gov.uk/foreign-travel-advice/myanmar')
    expect(adviceUrl('CZ', 'en')).toBe('https://www.gov.uk/foreign-travel-advice/czechia')
    expect(adviceUrl('GB', 'en')).toBe('https://www.gov.uk/foreign-travel-advice')
    expect(adviceUrl('GB', 'de')).toBe('https://www.auswaertiges-amt.de/de/service/laender/vereinigteskoenigreich-node')
    expect(adviceUrl('DE', 'de')).toBe('https://www.auswaertiges-amt.de/de/service/laender')
  })

  it('accepts lower-case codes', () => {
    expect(adviceUrl('pt', 'en')).toBe('https://www.gov.uk/foreign-travel-advice/portugal')
  })

  it('falls back to the index page without a slug', () => {
    expect(adviceUrl('TV', 'en')).toBe('https://www.gov.uk/foreign-travel-advice')
    expect(adviceUrl('TV', 'de')).toBe('https://www.auswaertiges-amt.de/de/service/laender')
  })

  it('adds no tracking parameters', () => {
    for (const code of ['TH', 'US', 'TV'])
      for (const lang of ['en', 'de'] as const) expect(adviceUrl(code, lang)).not.toContain('?')
  })
})
