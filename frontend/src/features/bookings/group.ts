import { i18n } from '../../shared/i18n'
import type { Booking } from './api'
import { weekdayDate } from './dates'

export interface BookingGroup {
  key: string
  label: string
  bookings: Booking[]
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Local calendar date (YYYY-MM-DD) of an instant. */
export function localDate(iso: string): string {
  const d = new Date(iso)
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
 * Groups by the local date of `starts_at`. Dates that fall on a trip day (start_date + position)
 * are labelled "Day N · date"; other dates by date alone; bookings without a date go last.
 */
export function groupBookings(bookings: Booking[], dayCount: number, tripStart: string | null): BookingGroup[] {
  const dayNumber = new Map<string, number>()
  if (tripStart) for (let i = 0; i < dayCount; i++) dayNumber.set(addDays(tripStart, i), i + 1)

  const byDate = new Map<string, Booking[]>()
  const undated: Booking[] = []
  for (const b of bookings) {
    if (!b.starts_at) undated.push(b)
    else byDate.set(localDate(b.starts_at), [...(byDate.get(localDate(b.starts_at)) ?? []), b])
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
