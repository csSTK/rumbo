// Evaluator for the subset of OSM `opening_hours` that the stop UI shows, a hand-written port of
// the backend (`planner/opening_hours.py`). The cases both sides must agree on live in
// backend/tests/planner/opening_hours_reference.json (its `subset` text lists what is supported).
// Pure and offline. Anything outside the subset is 'unknown'; no function throws.

export type DayKind = 'open' | 'closed' | 'always' | 'unknown'

export interface DayHours {
  kind: DayKind
  /** Open spans of the date as [HH:MM, HH:MM], ascending; the end of the date is "24:00". */
  intervals: [string, string][]
}

const DAY_END = 1440
const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']
const WEEKDAY = '(?:Mo|Tu|We|Th|Fr|Sa|Su)'
const SELECTOR_ITEM = new RegExp(`^(?:PH|${WEEKDAY}(?:-${WEEKDAY})?)$`)
const SELECTOR_ITEMS = new RegExp(`^(?:PH|${WEEKDAY}(?:-${WEEKDAY})?)(?:,(?:PH|${WEEKDAY}(?:-${WEEKDAY})?))*$`)
const TIME_RANGE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/

type Range = readonly [number, number]
type Selector = { ph: true } | { ph: false; from: number; to: number }

interface SubRule {
  /** null = every day */
  selectors: Selector[] | null
  /** [] = off */
  times: Range[]
}

type Group = SubRule[]

const unknown = (): DayHours => ({ kind: 'unknown', intervals: [] })

function minutes(h: string, m: string, isEnd: boolean): number | null {
  const hours = Number(h)
  const mins = Number(m)
  if (mins > 59 || hours > 24) return null
  if (hours === 24 && (mins !== 0 || !isEnd)) return null
  return hours * 60 + mins
}

/** Parses 'HH:MM-HH:MM' to [start, end] where end <= start means it runs past midnight. */
function parseTime(token: string): Range | null {
  const m = TIME_RANGE.exec(token)
  if (!m) return null
  const start = minutes(m[1]!, m[2]!, false)
  const end = minutes(m[3]!, m[4]!, true)
  if (start === null || end === null || start === end) return null
  return [start, end]
}

function parseTimes(text: string): Range[] | null {
  const times: Range[] = []
  for (const token of text.split(',')) {
    const range = parseTime(token.trim())
    if (!range) return null
    times.push(range)
  }
  return times
}

function parseSelectors(text: string): Selector[] | null {
  if (!SELECTOR_ITEMS.test(text)) return null
  return text.split(',').map((item): Selector => {
    if (item === 'PH') return { ph: true }
    const [a, b] = item.split('-') as [string, string | undefined]
    const from = WEEKDAYS.indexOf(a)
    return { ph: false, from, to: b === undefined ? from : WEEKDAYS.indexOf(b) }
  })
}

/** One comma part: 'WD times', 'WD off', 'times', 'off', '24/7' or a bare weekday selector. */
function parsePart(part: string): { selectors: Selector[] | null; times: Range[] } | 'selector' | null {
  if (part === '24/7') return { selectors: null, times: [[0, DAY_END]] }
  if (part === 'off' || part === 'closed') return { selectors: null, times: [] }
  if (/^\d/.test(part)) {
    const times = parseTimes(part)
    return times && { selectors: null, times }
  }
  const space = part.indexOf(' ')
  if (space < 0) return SELECTOR_ITEM.test(part) ? 'selector' : null
  const selectors = parseSelectors(part.slice(0, space))
  const rest = part.slice(space + 1).trim()
  if (!selectors) return null
  if (rest === 'off' || rest === 'closed') return { selectors, times: [] }
  const times = parseTimes(rest)
  return times && { selectors, times }
}

function parseGroup(text: string): Group | null {
  const group: Group = []
  const pending: string[] = [] // 'Mo,We,Fr 10:00-14:00': bare selectors lead the first sub-rule
  for (const raw of text.split(',')) {
    const part = raw.trim()
    if (part === '') return null
    const bare = SELECTOR_ITEM.test(part)
    if (bare && group.length === 0) {
      pending.push(part)
      continue
    }
    const parsed = parsePart(pending.length > 0 ? [...pending, part].join(',') : part)
    if (!parsed || parsed === 'selector') return null
    pending.length = 0
    const last = group[group.length - 1]
    if (/^\d/.test(part) && part !== '24/7' && last) {
      // '09:00-12:00, 14:00-16:00': more time ranges of the previous sub-rule
      if (last.times.length === 0) return null
      last.times.push(...parsed.times)
    } else if (last && parsed.selectors === null && parsed.times.length === 0) {
      return null // ', off' is not supported
    } else {
      group.push(parsed)
    }
  }
  return pending.length > 0 ? null : group
}

function parseRule(rule: string): Group[] | null {
  if (typeof rule !== 'string') return null
  const pieces = rule.split('"')
  if (pieces.length % 2 === 0) return null // unbalanced quote
  const stripped = pieces.filter((_, i) => i % 2 === 0).join(' ').replace(/\s+/g, ' ').trim()
  if (stripped === '') return null
  const groups: Group[] = []
  for (const text of stripped.split(';')) {
    const group = parseGroup(text.trim())
    if (!group) return null
    groups.push(group)
  }
  return groups
}

function selectorMatches(sel: Selector, weekday: number, isTarget: boolean, holiday: boolean): boolean {
  if (sel.ph) return holiday && isTarget
  if (sel.from <= sel.to) return weekday >= sel.from && weekday <= sel.to
  return weekday >= sel.from || weekday <= sel.to
}

function subMatches(sub: SubRule, weekday: number, isTarget: boolean, holiday: boolean): boolean {
  return sub.selectors === null || sub.selectors.some((s) => selectorMatches(s, weekday, isTarget, holiday))
}

function merge(spans: Range[]): Range[] {
  const sorted = [...spans].filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: [number, number][] = []
  for (const [a, b] of sorted) {
    const last = out[out.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

function resolve(groups: Group[], weekday: number, holiday: boolean): Range[] {
  const previous = (weekday + 6) % 7
  let state: Range[] = []
  for (const group of groups) {
    const own: Range[] = []
    const spill: Range[] = []
    let matches = false
    for (const sub of group) {
      if (subMatches(sub, weekday, true, holiday)) {
        // only the leading rule of a ',' group replaces earlier rules; later ones add to them
        if (sub === group[0] || sub.times.length === 0) matches = true
        if (sub.times.length === 0) {
          own.length = 0 // an additional 'off' rule drops what the earlier rules of the group gave
          spill.length = 0
        }
        for (const [s, e] of sub.times) own.push(e > s ? [s, e] : [s, DAY_END])
      }
      if (subMatches(sub, previous, false, holiday)) {
        for (const [s, e] of sub.times) if (e < s && e > 0) spill.push([0, e])
      }
    }
    state = matches ? [...own, ...spill] : [...state, ...own, ...spill]
  }
  return merge(state)
}

function weekdayOf(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  if (d.toISOString().slice(0, 10) !== date) return null
  return (d.getUTCDay() + 6) % 7
}

function hhmm(total: number): string {
  const h = Math.floor(total / 60)
  const m = total % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function spansOf(rule: string, date: string, holiday: boolean): Range[] | null {
  const weekday = weekdayOf(date)
  if (weekday === null) return null
  const groups = parseRule(rule)
  return groups && resolve(groups, weekday, holiday)
}

/** Opening hours of one local date; `holiday` makes the rule's PH selectors apply to it. */
export function dayHours(rule: string, date: string, holiday = false): DayHours {
  try {
    const spans = spansOf(rule, date, holiday)
    if (!spans) return unknown()
    if (spans.length === 0) return { kind: 'closed', intervals: [] }
    const intervals = spans.map(([a, b]): [string, string] => [hhmm(a), hhmm(b)])
    const always = spans.length === 1 && spans[0]![0] === 0 && spans[0]![1] === DAY_END
    return { kind: always ? 'always' : 'open', intervals }
  } catch {
    return unknown()
  }
}

/** The seven dates from `monday` on; dates in `holidays` use their PH rules. */
export function weekHours(rule: string, monday: string, holidays: Iterable<string> = []): DayHours[] {
  const holidaySet = new Set(holidays)
  const start = /^(\d{4})-(\d{2})-(\d{2})$/.exec(monday)
  if (!start) return Array.from({ length: 7 }, unknown)
  const base = Date.UTC(Number(start[1]), Number(start[2]) - 1, Number(start[3]))
  return Array.from({ length: 7 }, (_, i) => {
    const date = new Date(base + i * 86_400_000).toISOString().slice(0, 10)
    return dayHours(rule, date, holidaySet.has(date))
  })
}

/** True/false at the place-local 'YYYY-MM-DDTHH:MM[:SS]'; null when unknown. */
export function isOpen(rule: string, localDateTime: string, holiday = false): boolean | null {
  try {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(localDateTime)
    if (!m) return null
    const spans = spansOf(rule, m[1]!, holiday)
    if (!spans) return null
    const at = Number(m[2]) * 60 + Number(m[3]) + Number(m[4] ?? 0) / 60
    return spans.some(([a, b]) => at >= a && at < b)
  } catch {
    return null
  }
}
