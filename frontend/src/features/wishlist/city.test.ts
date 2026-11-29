import { describe, expect, it } from 'vitest'
import { placeCity } from './city'

describe('placeCity', () => {
  it('takes the last address part that is not the country, without the postcode', () => {
    expect(placeCity('Cafe', 'Rua Garrett 120, 1200-205 Lisboa, Portugal', 'PT', 'en')).toBe('Lisboa')
    expect(placeCity('Cafe', 'Mariahilfer Str. 1, 1060 Wien', 'AT', 'en')).toBe('Wien')
  })
  it('strips postcodes of other countries and ignores street-only addresses', () => {
    expect(placeCity('X', '1 Main St, Springfield, IL 62701, USA', 'US', 'en')).toBe('Springfield')
    expect(placeCity('X', 'Damrak 1, 1012 AB Amsterdam, Netherlands', 'NL', 'en')).toBe('Amsterdam')
    expect(placeCity('X', 'The Mall, London SW1A 2AA, UK', 'GB', 'en')).toBe('London')
    expect(placeCity('X', 'Rua Garrett 120', 'PT', 'en')).toBe('Portugal')
    expect(placeCity('X', '75001 Paris, France', 'FR', 'en')).toBe('Paris')
  })
  it('falls back to the country in the UI language', () => {
    expect(placeCity('Cafe', null, 'PT', 'en')).toBe('Portugal')
    expect(placeCity('Cafe', null, 'DE', 'de')).toBe('Deutschland')
  })
  it('does not repeat the place name as the city', () => {
    expect(placeCity('Cascais', 'Cascais', 'PT', 'en')).toBe('Portugal')
  })
  it('is null without address or known country', () => {
    expect(placeCity('x', null, 'ZZ', 'en')).toBeNull()
  })
})
