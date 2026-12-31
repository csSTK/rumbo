import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync('src/features/trips/trips.css', 'utf8')

/** Every rule that sets the phone header's right margin, as [selector, body]. */
function marginRules() {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => [m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim(), m[2]] as const)
    .filter(([sel, body]) => sel.includes('.trip-page__header') && /margin-right/.test(body))
}

describe('phone trip header right inset', () => {
  it('reserves room for the floating buttons only while one renders', () => {
    const rules = marginRules()
    expect(rules.length).toBeGreaterThan(0)
    for (const [sel] of rules) {
      expect(sel).toContain(':has(> .sparkle-button')
      expect(sel).toContain('> .planner-button')
    }
  })
})
