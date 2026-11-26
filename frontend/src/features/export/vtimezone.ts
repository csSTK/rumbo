/** Time zone helpers for the .ics export: wall-clock times in an IANA zone and VTIMEZONE blocks, built from Intl offsets. */

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const DAY_MS = 86_400_000
const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
    formatters.set(zone, f)
  }
  return f
}

/** Whether Intl knows the zone. */
export function isValidZone(zone: string): boolean {
  try {
    formatter(zone)
    return true
  } catch {
    return false
  }
}

/** The zone's UTC offset in minutes at a UTC instant. */
export function offsetMinutes(zone: string, utcMs: number): number {
  const p: Record<string, number> = {}
  for (const part of formatter(zone).formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value)
  }
  const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return Math.round((local - Math.floor(utcMs / 1000) * 1000) / 60_000)
}

function localStamp(ms: number): string {
  const d = new Date(ms)
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

/** The instant as local wall-clock time in the zone: YYYYMMDDTHHMMSS. */
export function zonedStamp(zone: string, utcMs: number): string {
  return localStamp(utcMs + offsetMinutes(zone, utcMs) * 60_000)
}

function formatOffset(min: number): string {
  const abs = Math.abs(min)
  return `${min < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
}

interface Transition {
  at: number
  from: number
  to: number
}

/** Offset changes of the zone between two instants: a daily scan, then a bisection down to the minute. */
function transitions(zone: string, fromMs: number, toMs: number): Transition[] {
  const out: Transition[] = []
  let prevMs = fromMs
  let prevOff = offsetMinutes(zone, prevMs)
  for (let t = fromMs + DAY_MS; t <= toMs + DAY_MS; t += DAY_MS) {
    const off = offsetMinutes(zone, t)
    if (off !== prevOff) {
      let lo = prevMs
      let hi = t
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000
        if (mid <= lo) break
        if (offsetMinutes(zone, mid) === prevOff) lo = mid
        else hi = mid
      }
      out.push({ at: hi, from: prevOff, to: off })
    }
    prevMs = t
    prevOff = off
  }
  return out
}

/** A VTIMEZONE (unfolded content lines) for the zone, with the offset changes of the years around the given instants. */
export function vtimezoneLines(zone: string, instantsMs: number[]): string[] {
  const years = instantsMs.map((ms) => new Date(ms).getUTCFullYear())
  const scanFrom = Date.UTC(Math.min(...years) - 1, 0, 1)
  const scanTo = Date.UTC(Math.max(...years) + 1, 0, 1)
  const changes = transitions(zone, scanFrom, scanTo)
  const lines = ['BEGIN:VTIMEZONE', `TZID:${zone}`]
  if (changes.length === 0) {
    const off = formatOffset(offsetMinutes(zone, scanFrom))
    lines.push('BEGIN:STANDARD', 'DTSTART:19700101T000000', `TZOFFSETFROM:${off}`, `TZOFFSETTO:${off}`, 'END:STANDARD')
  } else {
    for (const c of changes) {
      const kind = c.to > c.from ? 'DAYLIGHT' : 'STANDARD'
      lines.push(
        `BEGIN:${kind}`,
        `DTSTART:${localStamp(c.at + c.from * 60_000)}`,
        `TZOFFSETFROM:${formatOffset(c.from)}`,
        `TZOFFSETTO:${formatOffset(c.to)}`,
        `END:${kind}`,
      )
    }
  }
  lines.push('END:VTIMEZONE')
  return lines
}
