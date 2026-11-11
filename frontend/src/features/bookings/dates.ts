import { currentFormatters } from '../../shared/i18n'

/** "Tue, Nov 10" / "Di., 10. Nov." in the app language (a local calendar date, no time zone shift). */
export function weekdayDate(date: Date): string {
  return new Intl.DateTimeFormat(currentFormatters().language, { weekday: 'short', day: 'numeric', month: 'short' }).format(date)
}

/** "09:30" in the app language and the device's time zone. */
export function timeOfDay(iso: string): string {
  return new Intl.DateTimeFormat(currentFormatters().language, { hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
}
