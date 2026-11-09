import { afterEach, describe, expect, it } from 'vitest'
import { buildMapStyle, readMapColors } from './mapStyle'

afterEach(() => {
  document.documentElement.removeAttribute('style')
})

const light = { land: '#e4eee6', water: '#bfdde6', road: '#ffffff', route: '#0b6e8f', routeEstimate: '#4a6470' }
const dark = { land: '#0f1b20', water: '#0b2a35', road: '#1e3440', route: '#5bb8d4', routeEstimate: '#a9bec7' }

function paint(style: ReturnType<typeof buildMapStyle>, id: string) {
  const layer = style.layers.find((l) => l.id === id)
  return (layer as { paint: Record<string, unknown> }).paint
}

describe('buildMapStyle', () => {
  it('colors land, water and roads from the given map colors', () => {
    const style = buildMapStyle(light)
    expect(paint(style, 'land')['background-color']).toBe(light.land)
    expect(paint(style, 'water')['fill-color']).toBe(light.water)
    expect(paint(style, 'road')['line-color']).toBe(light.road)
  })

  it('produces a different style for dark colors', () => {
    const style = buildMapStyle(dark)
    expect(paint(style, 'land')['background-color']).toBe(dark.land)
    expect(paint(style, 'water')['fill-color']).toBe(dark.water)
    expect(paint(style, 'road')['line-color']).toBe(dark.road)
  })

  it('uses a keyless vector source', () => {
    const style = buildMapStyle(light)
    const source = style.sources.openfreemap as { type: string; url: string }
    expect(source.type).toBe('vector')
    expect(source.url).not.toMatch(/key=/)
  })
})

describe('readMapColors', () => {
  it('reads the map tokens from the document at runtime', () => {
    const root = document.documentElement
    root.style.setProperty('--color-map-land', ' #111111 ')
    root.style.setProperty('--color-map-water', '#222222')
    root.style.setProperty('--color-map-road', '#333333')
    root.style.setProperty('--color-accent', '#444444')
    root.style.setProperty('--color-ink-muted', '#555555')
    expect(readMapColors()).toEqual({
      land: '#111111',
      water: '#222222',
      road: '#333333',
      route: '#444444',
      routeEstimate: '#555555',
    })
  })
})
