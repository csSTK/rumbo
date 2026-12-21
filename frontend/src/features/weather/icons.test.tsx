import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { WeatherKind } from './api'
import { WeatherIcon } from './icons'

const KINDS: WeatherKind[] = ['clear', 'partly', 'cloudy', 'fog', 'drizzle', 'rain', 'showers', 'snow', 'thunder']

describe('weather icons (Lucide)', () => {
  it.each(KINDS)('%s is a decorative 14px Lucide svg with a 2px currentColor stroke', (kind) => {
    const { container } = render(<WeatherIcon kind={kind} />)
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('class')).toContain('lucide')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
    expect(svg?.getAttribute('stroke')).toBe('currentColor')
    expect(svg?.getAttribute('stroke-width')).toBe('2')
    expect(svg?.getAttribute('width')).toBe('14')
    expect(svg?.getAttribute('height')).toBe('14')
  })
})
