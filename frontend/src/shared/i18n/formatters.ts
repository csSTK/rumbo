import type { Language } from './languages'

/** Intl-based formatters for one language. Dates are plain YYYY-MM-DD, shown without time zone shifts. */
export function createFormatters(language: Language) {
  const utc = (iso: string) => new Date(`${iso}T00:00:00Z`)
  const date = new Intl.DateTimeFormat(language, { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })
  const dayMonth = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' })
  const dayMonthYear = new Intl.DateTimeFormat(language, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
  const weekday = new Intl.DateTimeFormat(language, { weekday: 'short', timeZone: 'UTC' })
  const weekdayLong = new Intl.DateTimeFormat(language, { weekday: 'long', timeZone: 'UTC' })
  const clock = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })
  const clock24 = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', hourCycle: 'h24', timeZone: 'UTC' })
  const list = new Intl.ListFormat(language, { style: 'long', type: 'conjunction' })
  const number = new Intl.NumberFormat(language)
  const dateTime = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' })
  // Local-zone formats for Dates built from local parts (no zone option, so no shift).
  const weekdayDay = new Intl.DateTimeFormat(language, { weekday: 'short', day: 'numeric', month: 'short' })
  const dayMonthTime = new Intl.DateTimeFormat(language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  const relative = new Intl.RelativeTimeFormat(language, { numeric: 'auto', style: 'short' })
  const metres = new Intl.NumberFormat(language, { style: 'unit', unit: 'meter', maximumFractionDigits: 0 })
  const kilometres = new Intl.NumberFormat(language, { style: 'unit', unit: 'kilometer', maximumFractionDigits: 1 })
  const wholeKilometres = new Intl.NumberFormat(language, { style: 'unit', unit: 'kilometer', maximumFractionDigits: 0 })

  const timeFormats = new Map<string, Intl.DateTimeFormat>()
  /** One cached time format per zone; '' is the device zone, also used for an unknown zone name. */
  function timeFormat(zone: string): Intl.DateTimeFormat {
    let f = timeFormats.get(zone)
    if (!f) {
      try {
        f = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', timeZone: zone || undefined })
      } catch {
        f = timeFormat('')
      }
      timeFormats.set(zone, f)
    }
    return f
  }

  function formatCurrency(amount: number, currency: string, opts?: { maximumFractionDigits?: number }): string {
    const digits = opts?.maximumFractionDigits
    const fraction = digits === undefined ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits }
    try {
      return new Intl.NumberFormat(language, { style: 'currency', currency, ...fraction }).format(amount)
    } catch {
      return `${digits === undefined ? number.format(amount) : new Intl.NumberFormat(language, fraction).format(amount)} ${currency}`
    }
  }

  return {
    language,
    /** 11.11.2026 (de), 11/11/2026 (en). */
    formatDate: (iso: string) => date.format(utc(iso)),
    /** "May 1 – May 8, 2027" (en), "1. Mai – 8. Mai 2027" (de). */
    formatDateRange(start: string | null, end: string | null): string | null {
      if (!start) return null
      if (!end || end === start) return dayMonthYear.format(utc(start))
      return `${dayMonth.format(utc(start))} – ${dayMonthYear.format(utc(end))}`
    },
    /** Short weekday of a plain date: Tue (en), Di (de). */
    formatWeekday: (iso: string) => weekday.format(utc(iso)),
    /** Full weekday of a plain date: Tuesday (en), Dienstag (de). */
    formatWeekdayLong: (iso: string) => weekdayLong.format(utc(iso)),
    /** A wall-clock time 'HH:MM' (end of day '24:00') in 24 h form with the language's digits: 18:00. */
    formatClock: (hhmm: string) => (hhmm === '24:00' ? clock24.format(utc('1970-01-01')) : clock.format(new Date(`1970-01-01T${hhmm}:00Z`))),
    /** Items as a language-correct list: 'a, b and c'. */
    formatList: (items: string[]) => list.format(items),
    formatNumber: (n: number) => number.format(n),
    /** A number with exactly `digits` decimals: 1.5 (en), 1,5 (de). */
    formatDecimal: (n: number, digits: number) =>
      new Intl.NumberFormat(language, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n),
    /** A distance in metres with its unit word: 800 m, 1.5 km (en), 1,5 km (de); whole kilometres from 10 km. Shorter than 1 km rounds to whole metres. */
    formatDistance(meters: number): string {
      if (Math.round(meters) < 1000) return metres.format(Math.round(meters))
      const km = meters / 1000
      return (km >= 10 ? wholeKilometres : kilometres).format(km)
    },
    /** A local calendar date (a Date built from local parts) as weekday, day and short month: Tue, Nov 10 (en), Di., 10. Nov. (de). */
    formatWeekdayDate: (date: Date) => weekdayDay.format(date),
    /** A local date and time without the year, as formatAsOf shows it: Nov 10, 09:41 AM (en), 10. Nov., 09:41 (de). */
    formatDayMonthTime: (at: Date) => dayMonthTime.format(at),
    /** A relative time, short style, with a negative value for the past: 2 hr. ago (en), vor 25 Min. (de). */
    formatRelative: (value: number, unit: Intl.RelativeTimeFormatUnit) => relative.format(value, unit),
    /** An instant (ISO 8601 with offset) as local date and time. */
    formatDateTime: (iso: string) => dateTime.format(new Date(iso)),
    /** An instant (epoch ms or ISO 8601) as clock time in an IANA zone (device zone when missing or invalid): 21:17 (de), 09:17 PM (en). */
    formatTime: (instant: number | string, zone?: string | null) => timeFormat(zone ?? '').format(new Date(instant)),
    /** A major amount (45.5) as currency text; unknown currency codes fall back to "45.5 XYZ". `maximumFractionDigits` fixes the decimals (0 gives whole units, also in the fallback). */
    formatCurrency,
  }
}

export type Formatters = ReturnType<typeof createFormatters>
