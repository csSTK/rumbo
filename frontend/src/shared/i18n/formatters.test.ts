import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFormatters } from './formatters'

describe('createFormatters: weekday date, relative age and decimals', () => {
  it('formats a local calendar date as weekday, day and short month', () => {
    const date = new Date(2026, 10, 10)
    expect(createFormatters('en').formatWeekdayDate(date)).toBe('Tue, Nov 10')
    expect(createFormatters('de').formatWeekdayDate(date)).toBe('Di., 10. Nov.')
  })

  it('formats a relative age in whole units of the language', () => {
    expect(createFormatters('en').formatRelative(-2, 'hour')).toBe('2 hr. ago')
    expect(createFormatters('de').formatRelative(-25, 'minute')).toBe('vor 25 Min.')
  })

  it('formats a day, month and time without a year', () => {
    const at = new Date(2026, 10, 10, 9, 41)
    expect(createFormatters('en').formatDayMonthTime(at)).toBe('Nov 10, 09:41 AM')
    expect(createFormatters('de').formatDayMonthTime(at)).toBe('10. Nov., 09:41')
  })

  it('formats a number with a fixed count of decimals in the language', () => {
    expect(createFormatters('en').formatDecimal(1.5, 1)).toBe('1.5')
    expect(createFormatters('de').formatDecimal(1.5, 1)).toBe('1,5')
    expect(createFormatters('de').formatDecimal(2, 0)).toBe('2')
  })
})

describe('direct Intl calls', () => {
  // Display formatting goes through the shared formatters: these files must not build an Intl formatter
  // with a display language. A fixed 'en-US' parse (zone arithmetic, not shown to anyone) is allowed.
  const FILES = [
    '../../features/bookings/dates.ts',
    '../../features/weather/api.ts',
    '../../features/trips/OfflineMapControl.tsx',
  ]
  const DISPLAY_INTL = /new Intl\.\w+\(\s*(?!'en-US')/

  it('builds no Intl formatter with a display language in the display helpers', () => {
    for (const file of FILES) {
      const source = readFileSync(join(__dirname, file), 'utf8')
      expect(source.split('\n').filter((line) => DISPLAY_INTL.test(line)), file).toEqual([])
    }
  })
})
