/** One stop of the trip that a reply may name. */
export interface StopRef {
  id: string
  dayId: string
  name: string
}

export interface RefContext {
  /** Number of days in the trip (day numbers 1..dayCount exist). */
  dayCount: number
  stops: StopRef[]
}

export type Segment =
  | { type: 'text'; text: string }
  | { type: 'day'; text: string; day: number }
  | { type: 'stop'; text: string; stop: StopRef }

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Letters and digits (any script) count as word characters for the boundaries.
const BEFORE = '(?<![\\p{L}\\p{N}])'
const AFTER = '(?![\\p{L}\\p{N}])'

/**
 * Splits text into plain parts and references: 'Day N' / 'Tag N' for an existing day number and the exact
 * place names of the trip's stops (whole word, case-insensitive). Longer names win over shorter ones.
 */
export function findReferences(text: string, ctx: RefContext): Segment[] {
  const names = new Map<string, StopRef>()
  for (const stop of ctx.stops) {
    const key = stop.name.trim().toLowerCase()
    if (key && !names.has(key)) names.set(key, stop)
  }
  // Stop names come first so that, at the same position, a stop named like a day ('Day 1 Cafe') wins over 'Day 1'.
  const parts = [...names.keys()].sort((a, b) => b.length - a.length).map(escape)
  // Group 1 is always the stop group (never matching when the trip has no stops), group 2 the day number.
  const stopAlt = parts.length ? `(${parts.join('|')})` : '((?!))'
  const re = new RegExp(`${BEFORE}(?:${stopAlt}|(?:day|tag)\\s+(\\d{1,4}))${AFTER}`, 'giu')
  const segments: Segment[] = []
  let last = 0
  const push = (s: Segment) => {
    const prev = segments[segments.length - 1]
    if (s.type === 'text' && prev?.type === 'text') prev.text += s.text
    else segments.push(s)
  }
  for (const m of text.matchAll(re)) {
    const index = m.index ?? 0
    const hit = m[0]
    let seg: Segment | null = null
    if (m[1] !== undefined) {
      const stop = names.get(hit.toLowerCase())
      if (stop) seg = { type: 'stop', text: hit, stop }
    } else {
      const day = Number(m[2])
      if (day >= 1 && day <= ctx.dayCount) seg = { type: 'day', text: hit, day }
    }
    if (!seg) continue
    if (index > last) push({ type: 'text', text: text.slice(last, index) })
    push(seg)
    last = index + hit.length
  }
  if (last < text.length) push({ type: 'text', text: text.slice(last) })
  return segments
}
