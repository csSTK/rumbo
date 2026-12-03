// Sunrise and sunset for a place and a LOCAL calendar date: port of backend/src/rumbo/planner/sun.py
// (NOAA Solar Calculator equations, zenith 90.833 deg, rounded to the nearest minute). Pure, no I/O.

const ZENITH = 90.833
const rad = (deg: number) => (deg * Math.PI) / 180
const deg = (r: number) => (r * 180) / Math.PI

export interface SunTimes {
  /** Epoch ms, null in polar day/night. */
  sunrise: number | null
  sunset: number | null
  polar: 'day' | 'night' | null
}

function sunPosition(jc: number): { decl: number; eqtime: number } {
  const l0 = (((280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360) + 360) % 360
  const m = 357.52911 + jc * (35999.05029 - 0.0001537 * jc)
  const e = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc)
  const mr = rad(m)
  const c =
    Math.sin(mr) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) +
    Math.sin(2 * mr) * (0.019993 - 0.000101 * jc) +
    Math.sin(3 * mr) * 0.000289
  const omega = 125.04 - 1934.136 * jc
  const appLong = l0 + c - 0.00569 - 0.00478 * Math.sin(rad(omega))
  const seconds = 21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))
  const obliq = 23 + (26 + seconds / 60) / 60 + 0.00256 * Math.cos(rad(omega))
  const decl = deg(Math.asin(Math.sin(rad(obliq)) * Math.sin(rad(appLong))))
  const y = Math.tan(rad(obliq / 2)) ** 2
  const l0r = rad(l0)
  const eqtime =
    4 *
    deg(
      y * Math.sin(2 * l0r) -
        2 * e * Math.sin(mr) +
        4 * e * y * Math.sin(mr) * Math.cos(2 * l0r) -
        0.5 * y * y * Math.sin(4 * l0r) -
        1.25 * e * e * Math.sin(2 * mr),
    )
  return { decl, eqtime }
}

/** UTC offset in minutes of `zone` at the instant `ms`; zone undefined = device zone. */
function offsetMinutes(ms: number, zone: string | undefined): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return (asUtc - Math.floor(ms / 1000) * 1000) / 60000
}

function validZone(zone: string): string | undefined {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return zone
  } catch {
    return undefined
  }
}

export function sunTimes(lat: number, lon: number, date: string, zone: string): SunTimes {
  const tz = validZone(zone)
  const [y, mo, d] = date.split('-').map(Number)
  const midnightUtc = Date.UTC(y, mo - 1, d)
  // UTC offset at local noon of that date (two passes settle zones whose offset changes that day).
  let offset = offsetMinutes(midnightUtc + 12 * 3600000, tz)
  offset = offsetMinutes(midnightUtc + 12 * 3600000 - offset * 60000, tz)

  const noonUtc = 720 - offset
  const jd = midnightUtc / 86400000 + 2440587.5 + noonUtc / 1440
  const { decl, eqtime } = sunPosition((jd - 2451545.0) / 36525.0)
  const latr = rad(lat)
  const declr = rad(decl)
  const cosHa = Math.cos(rad(ZENITH)) / (Math.cos(latr) * Math.cos(declr)) - Math.tan(latr) * Math.tan(declr)
  if (cosHa < -1) return { sunrise: null, sunset: null, polar: 'day' }
  if (cosHa > 1) return { sunrise: null, sunset: null, polar: 'night' }
  const ha = deg(Math.acos(cosHa))
  let solarNoon = 720 - 4 * lon - eqtime
  // Same solar day as the local noon: shift by whole days (zones far from UTC).
  solarNoon += 1440 * Math.round((noonUtc - solarNoon) / 1440)
  const toMs = (minutes: number) => midnightUtc + Math.floor(minutes + 0.5) * 60000
  return { sunrise: toMs(solarNoon - 4 * ha), sunset: toMs(solarNoon + 4 * ha), polar: null }
}
