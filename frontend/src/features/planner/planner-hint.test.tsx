import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PlannerSheet } from './PlannerSheet'
import { TRIP } from './testUtil'

const css = readFileSync(join(process.cwd(), 'src/features/planner/planner.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

// Every style rule whose selector list contains the given selector, as its declaration body.
function ruleBodies(source: string, selector: string): string[] {
  const bodies: string[] = []
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].split(',').map((s) => s.trim()).includes(selector)) bodies.push(match[2])
  }
  return bodies
}

describe('empty planner hint', () => {
  it('stays mounted as the polite live region while empty', () => {
    const client = new QueryClient()
    const { container } = render(
      <QueryClientProvider client={client}>
        <PlannerSheet tripId={TRIP} runs={[]} canDraft canEdit onClose={() => {}} onPreview={() => {}} />
      </QueryClientProvider>,
    )
    const hint = container.querySelector('#planner-prompt-hint')
    expect(hint).not.toBeNull()
    expect(hint?.getAttribute('role')).toBe('status')
    expect(hint?.textContent).toBe('')
  })

  // The empty state is styled by its :empty rule. The element keeps a real box (screen readers
  // drop live regions that are display: contents, none or visibility: hidden); the gap is removed
  // by a negative margin. Layout itself is covered by the draft-review visual baselines.
  it('styles the empty state with a real box and no hiding or contents display', () => {
    const bodies = ruleBodies(css, '.planner__hint:empty')
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).not.toMatch(/display:\s*(none|contents)/)
    expect(bodies[0]).not.toMatch(/visibility:\s*hidden/)
  })
})
