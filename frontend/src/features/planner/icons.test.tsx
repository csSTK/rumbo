import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CloseIcon, DraftIcon } from './icons'

const ICONS = [
  ['DraftIcon', DraftIcon, '20'],
  ['CloseIcon', CloseIcon, '20'],
] as const

describe('planner icons (Lucide)', () => {
  it.each(ICONS)('%s is a decorative Lucide svg with a 2px currentColor stroke', (_n, Icon, size) => {
    const { container } = render(<Icon />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('class')).toContain('lucide')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
    expect(svg?.getAttribute('stroke')).toBe('currentColor')
    expect(svg?.getAttribute('stroke-width')).toBe('2')
    expect(svg?.getAttribute('width')).toBe(size)
    expect(svg?.getAttribute('height')).toBe(size)
  })
})
