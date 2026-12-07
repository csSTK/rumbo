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
  const number = new Intl.NumberFormat(language)
  const dateTime = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' })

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
    formatNumber: (n: number) => number.format(n),
    /** An instant (ISO 8601 with offset) as local date and time. */
    formatDateTime: (iso: string) => dateTime.format(new Date(iso)),
    /** An instant (epoch ms or ISO 8601) as clock time in an IANA zone (device zone when missing or invalid): 21:17 (de), 09:17 PM (en). */
    formatTime: (instant: number | string, zone?: string | null) => timeFormat(zone ?? '').format(new Date(instant)),
    /** A major amount (45.5) as currency text; unknown currency codes fall back to "45.5 XYZ". `maximumFractionDigits` fixes the decimals (0 gives whole units, also in the fallback). */
    formatCurrency,
  }
}

export type Formatters = ReturnType<typeof createFormatters>
