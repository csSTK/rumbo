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

describe('selectable marker states', () => {
  const rule = (selector: string) => markerRules().find((r) => r.selector === selector)

  it('shows focus with an outline, apart from the active halo, and without a transition', () => {
    const focus = rule(".trip-map__marker[data-selectable]:focus-visible")
    expect(focus?.body).toMatch(/outline:[^;]*solid/)
    expect(focus?.body).not.toMatch(/outline:\s*none/)
    expect(focus?.body).not.toMatch(/shadow-focus/)
    expect(focus?.body).not.toMatch(/transition:\s*[^n\s]/)
    expect(rule('.trip-map__marker[data-active]')?.body).toMatch(/shadow-focus/)
  })

  it('gives a pressed pin feedback on a pseudo element, never a transform on the MapLibre-positioned element', () => {
    const selectable = markerRules().filter((r) => r.selector.split(',').some((s) => /\[data-selectable\](:[a-z-]+)*$/.test(s.trim())))
    expect(selectable.length).toBeGreaterThan(0)
    expect(selectable.filter((r) => /(^|[;\s])(transform|scale|translate)\s*:/.test(r.body))).toEqual([])
    const ring = rule('.trip-map__marker[data-selectable]::before')
    expect(ring?.body).toMatch(/var\(--press-scale\)/)
    expect(ring?.body).toMatch(/var\(--duration-press\)/)
    expect(ring?.body).toMatch(/var\(--ease-out\)/)
    const pressed = markerRules().find((r) => r.selector === '.trip-map__marker[data-selectable]:active::before')
    expect(pressed?.body).toMatch(/opacity:\s*1/)
  })
})
