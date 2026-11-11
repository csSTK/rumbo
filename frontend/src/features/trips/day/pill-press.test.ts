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

describe('day sheet pill press feedback', () => {
  it('does not scale a disabled pill on press', () => {
    const selectors = pressRuleSelectors(css)
    expect(selectors).not.toContain('.day-sheet__pill:active')
    expect(selectors).toContain('.day-sheet__pill:active:not(:disabled)')
  })

  it('resets the press scale for enabled pills under reduced motion', () => {
    const selectors = pressResetSelectors(css)
    expect(selectors).not.toContain('.day-sheet__pill:active')
    expect(selectors).toContain('.day-sheet__pill:active:not(:disabled)')
  })
})
