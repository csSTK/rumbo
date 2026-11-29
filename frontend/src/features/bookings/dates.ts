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

/** The device's IANA time zone (undefined when the browser does not tell). */
export function deviceZone(): string | undefined {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
}

/** The zone when it is a known IANA name, else null. */
export function knownZone(zone: string | null | undefined): string | null {
  if (!zone) return null
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return zone
  } catch {
    return null
  }
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Wall-clock parts of an instant in a zone, as the UTC millisecond value of the same wall time. */
function wallAsUtc(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(new Date(ms))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'))
}

/** ISO instant -> the `datetime-local` value (YYYY-MM-DDTHH:mm) on the wall clock of the zone. */
export function isoToZonedLocal(iso: string | null, zone: string): string {
  if (!iso) return ''
  const d = new Date(wallAsUtc(new Date(iso).getTime(), zone))
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** `datetime-local` value typed on the wall clock of a zone -> ISO instant (UTC), null when empty or invalid. */
export function zonedLocalToIso(local: string, zone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local)
  if (!m) return null
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
  if (Number.isNaN(wall)) return null
  let instant = wall - (wallAsUtc(wall, zone) - wall)
  const second = wallAsUtc(instant, zone) - instant
  if (instant + second !== wall) instant = wall - second
  return new Date(instant).toISOString()
}

/** All IANA zones the browser knows (empty when it cannot list them). */
export function allZones(): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf
  return supported ? supported('timeZone') : []
}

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
