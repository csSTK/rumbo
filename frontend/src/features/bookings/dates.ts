import { currentFormatters } from '../../shared/i18n'

/** "Tue, Nov 10" / "Di., 10. Nov." in the app language (a local calendar date, no time zone shift). */
export function weekdayDate(date: Date): string {
  return new Intl.DateTimeFormat(currentFormatters().language, { weekday: 'short', day: 'numeric', month: 'short' }).format(date)
}

/** "09:30" in the app language and the given IANA time zone (the device's when missing or invalid). */
export function timeOfDay(iso: string, timeZone?: string | null): string {
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }
  const language = currentFormatters().language
  const date = new Date(iso)
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat(language, { ...options, timeZone }).format(date)
    } catch {
      // unknown zone: fall through to the device zone
    }
  }
  return new Intl.DateTimeFormat(language, options).format(date)
}

/** "25 min. ago" / "2 hr. ago" / "yesterday" in the app language (whole minutes, hours, then days). */
export function relativeAge(iso: string, now: Date): string {
  const format = new Intl.RelativeTimeFormat(currentFormatters().language, { numeric: 'auto', style: 'short' })
  const minutes = Math.max(1, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000))
  if (minutes < 60) return format.format(-minutes, 'minute')
  if (minutes < 24 * 60) return format.format(-Math.round(minutes / 60), 'hour')
  return format.format(-Math.round(minutes / (24 * 60)), 'day')
}
