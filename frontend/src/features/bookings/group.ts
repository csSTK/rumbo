import { i18n } from '../../shared/i18n'
import type { Booking } from './api'
import { weekdayDate } from './dates'

export interface BookingGroup {
  key: string
  label: string
  bookings: Booking[]
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Calendar date (YYYY-MM-DD) of an instant in an IANA zone; the device zone when the zone is missing or invalid. */
export function localDate(iso: string, timeZone?: string | null): string {
  const d = new Date(iso)
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
    } catch {
      // unknown zone: fall through to the device zone
    }
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number)
  const next = new Date(y, m - 1, d + days)
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`
}

function dateLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return weekdayDate(new Date(y, m - 1, d))
}

/**
 * Groups by the date of `starts_at` in the booking's own time zone (device zone when it has none). Dates that fall on a trip day (start_date + position)
 * are labelled "Day N · date"; other dates by date alone; bookings without a date go last.
 */
export function groupBookings(bookings: Booking[], dayCount: number, tripStart: string | null): BookingGroup[] {
  const dayNumber = new Map<string, number>()
  if (tripStart) for (let i = 0; i < dayCount; i++) dayNumber.set(addDays(tripStart, i), i + 1)

  const byDate = new Map<string, Booking[]>()
  const undated: Booking[] = []
  for (const b of bookings) {
    if (!b.starts_at) undated.push(b)
    else {
      const date = localDate(b.starts_at, b.timezone)
      byDate.set(date, [...(byDate.get(date) ?? []), b])
    }
  }
  const groups = [...byDate.keys()].sort().map((date): BookingGroup => {
    const n = dayNumber.get(date)
    return {
      key: date,
      label: n ? i18n.t('bookings:dayLabel', { n, date: dateLabel(date) }) : dateLabel(date),
      bookings: byDate.get(date)!,
    }
  })
  if (undated.length > 0) groups.push({ key: 'undated', label: i18n.t('bookings:undated'), bookings: undated })
  return groups
}
