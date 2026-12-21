import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(process.cwd(), 'src/features/trips/day/day.css'), 'utf8')

// Every style rule whose body applies the press scale, as its list of selectors.
function pressRuleSelectors(source: string): string[] {
  const selectors: string[] = []
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!match[2].includes('scale(var(--press-scale))')) continue
    selectors.push(...match[1].split(',').map((s) => s.trim()))
  }
  return selectors
}

// Every rule that resets the press transform (reduced motion), as its list of selectors.
function pressResetSelectors(source: string): string[] {
  const selectors: string[] = []
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/transform:\s*none/.test(match[2])) continue
    selectors.push(...match[1].split(',').map((s) => s.trim()))
  }
  return selectors
}

describe('day sheet chip (.day-sheet__pill) press feedback', () => {
  it('does not scale a disabled chip on press', () => {
    const selectors = pressRuleSelectors(css)
    expect(selectors).not.toContain('.day-sheet__pill:active')
    expect(selectors).toContain('.day-sheet__pill:active:not(:disabled)')
  })

  it('resets the press scale for enabled chips under reduced motion', () => {
    const selectors = pressResetSelectors(css)
    expect(selectors).not.toContain('.day-sheet__pill:active')
    expect(selectors).toContain('.day-sheet__pill:active:not(:disabled)')
  })

  it('gives the day title edit button press, reduced-motion and focus rules', () => {
    expect(pressRuleSelectors(css)).toContain('.day-title__edit:active:not(:disabled)')
    expect(pressResetSelectors(css)).toContain('.day-title__edit:active:not(:disabled)')
    expect(css).toMatch(/\.day-title__edit:focus-visible,[^{]*\.day-title__input:focus-visible[^{]*\{[^}]*shadow-focus/)
  })

  it('cuts long day titles on itinerary day rows with an ellipsis', () => {
    const itinerary = readFileSync(join(process.cwd(), 'src/features/trips/itinerary/itinerary.css'), 'utf8')
    expect(itinerary).toMatch(/\.day-row__title\s*\{[^}]*text-overflow:\s*ellipsis/)
  })
})
