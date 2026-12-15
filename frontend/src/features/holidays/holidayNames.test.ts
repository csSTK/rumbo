import { describe, expect, it } from 'vitest'
import { holidayNames } from './api'

const BE = { local_name: 'Fête du Travail', name: 'Labour Day' }
const MX = { local_name: 'Día de la Independencia', name: 'Independence Day' }
const DE = { local_name: 'Tag der Deutschen Einheit', name: 'German Unity Day' }

describe('holidayNames', () => {
  it('shows only the local name in the UI language of the country', () => {
    expect(holidayNames(DE, 'DE', 'de')).toEqual(['Tag der Deutschen Einheit'])
    expect(holidayNames(DE, 'at', 'de-AT')).toEqual(['Tag der Deutschen Einheit'])
    expect(holidayNames(MX, 'MX', 'es')).toEqual(['Día de la Independencia'])
    expect(holidayNames(MX, 'ES', 'es-ES')).toEqual(['Día de la Independencia'])
    expect(holidayNames(BE, 'BE', 'fr')).toEqual(['Fête du Travail'])
  })

  it('adds the English name when the local one is in another language than the UI', () => {
    expect(holidayNames(DE, 'DE', 'fr')).toEqual(['Tag der Deutschen Einheit', 'German Unity Day'])
    expect(holidayNames(DE, 'DE', 'es')).toEqual(['Tag der Deutschen Einheit', 'German Unity Day'])
    expect(holidayNames(BE, 'BE', 'de')).toEqual(['Fête du Travail', 'Labour Day'])
    expect(holidayNames(MX, 'MX', 'en')).toEqual(['Día de la Independencia', 'Independence Day'])
  })

  it('shows one name when both are equal or one is missing', () => {
    expect(holidayNames({ local_name: 'Christmas Day', name: 'christmas day' }, 'US', 'fr')).toEqual(['Christmas Day'])
    expect(holidayNames({ local_name: '', name: 'Easter' }, 'US', 'es')).toEqual(['Easter'])
  })
})
