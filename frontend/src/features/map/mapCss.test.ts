// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(__dirname, 'map.css'), 'utf8')

/** Declarations of every rule whose selector mentions `.trip-map__marker`. */
function markerRules(): { selector: string; body: string }[] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .map((m) => ({ selector: m[1].trim(), body: m[2] }))
    .filter((r) => r.selector.includes('.trip-map__marker'))
}

describe('map marker shadows', () => {
  it('no marker uses the sheet float shadow, so stacked markers cannot form dark blobs', () => {
    const offenders = markerRules().filter((r) => r.body.includes('--shadow-float'))
    expect(offenders.map((r) => r.selector)).toEqual([])
  })

  it('the base marker casts no shadow of its own', () => {
    const base = markerRules().find((r) => r.selector === '.trip-map__marker')
    expect(base?.body).not.toMatch(/box-shadow/)
  })
})
