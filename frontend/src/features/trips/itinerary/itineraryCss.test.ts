import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync('src/features/trips/itinerary/itinerary.css', 'utf8')

// The stop live region (`.visually-hidden`, absolute) is placed in the timeline. Its containing block is the
// nearest positioned ancestor, so the timeline must be positioned: otherwise the region is positioned against the
// fixed sheet, outside the scrolling body, and scrollIntoView moves the sheet (rumbo-zmi.288).
it('positions the day timeline so its live region stays inside the scrolling sheet body', () => {
  const start = css.indexOf('.day-timeline {')
  expect(start).toBeGreaterThan(-1)
  const rule = css.slice(start, css.indexOf('}', start))
  expect(rule).toMatch(/position:\s*relative/)
})
