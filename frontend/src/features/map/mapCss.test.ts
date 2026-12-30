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

/** Top-level-ish rules of a stylesheet as selector and declaration body pairs (comments removed). */
function rulesOf(source: string): { selector: string; body: string }[] {
  return [...source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({
    selector: m[1].trim(),
    body: m[2],
  }))
}

/** Specificity as [ids, classes and attributes and pseudo-classes, types] of one selector. */
function specificity(selector: string): number[] {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length
  const classes = (selector.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):[\w-]+/g) ?? []).length
  const types = (selector.replace(/[.#:[][^\s>+~,]*/g, ' ').match(/(^|[\s>+~,])[a-z][\w-]*/gi) ?? []).length
  return [ids, classes, types]
}

function outranks(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}

describe('map-unavailable pointer events', () => {
  const fallbackRule = rulesOf(readFileSync(join(__dirname, 'map-unavailable.css'), 'utf8')).find(
    (r) => /pointer-events:\s*none/.test(r.body) && r.selector.includes('.map-unavailable'),
  )

  // The host stylesheets that make their direct children pointer-events auto (the trip page and the shared page).
  const hosts = [
    { file: '../trips/trips.css', selector: '.trip-page > *' },
    { file: '../sharing/sharing.css', selector: '.shared > *' },
  ]

  it('the fallback keeps pointer-events none', () => {
    expect(fallbackRule).toBeDefined()
  })

  for (const host of hosts) {
    it(`outranks the host rule ${host.selector} from ${host.file}, so it holds in every host`, () => {
      const hostRule = rulesOf(readFileSync(join(__dirname, host.file), 'utf8')).find((r) => r.selector === host.selector)
      // Guards against the host rule being renamed, which would make the check vacuous.
      expect(hostRule?.body).toMatch(/pointer-events:\s*auto/)
      expect(outranks(specificity(fallbackRule!.selector), specificity(host.selector))).toBe(true)
    })
  }
})
