import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync('src/features/journal/story-print.css', 'utf8')

it('keeps the map credit visible and in the flow in print', () => {
  const print = css.slice(css.indexOf('@media print'))
  const rules = [...print.matchAll(/([^{}]*\.story__credit[^{}]*)\{([^}]*)\}/g)]
  expect(rules.length).toBeGreaterThan(0)
  for (const [, , body] of rules) {
    expect(body).not.toMatch(/display:\s*none/)
    expect(body).not.toMatch(/visibility:\s*hidden/)
    expect(body).not.toMatch(/position:\s*(fixed|absolute)/)
  }
})
