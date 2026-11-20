import { afterEach, describe, expect, it } from 'vitest'
import { buildMapStyle, readMapColors, transportLayers } from './mapStyle'

afterEach(() => {
  document.documentElement.removeAttribute('style')
})

const light = { land: '#e4eee6', water: '#bfdde6', road: '#ffffff', route: '#0b6e8f', routeEstimate: '#4a6470', label: '#34505c', labelHalo: '#eef4f1', transport: '#0f2530' }
const dark = { land: '#0f1b20', water: '#0b2a35', road: '#1e3440', route: '#5bb8d4', routeEstimate: '#a9bec7', label: '#c3d4da', labelHalo: '#0f1b20', transport: '#e8f1f4' }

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

  it('has token-colored place and road label layers with OpenFreeMap glyphs', () => {
    for (const colors of [light, dark]) {
      const style = buildMapStyle(colors)
      expect(style.glyphs).toBe('https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf')
      const labels = style.layers.filter((l) => l.type === 'symbol')
      const ids = labels.map((l) => l.id)
      expect(ids).toEqual(expect.arrayContaining(['place-label', 'road-label']))
      for (const layer of labels) {
        const p = (layer as { paint: Record<string, unknown> }).paint
        expect(p['text-color']).toBe(colors.label)
        expect(p['text-halo-color']).toBe(colors.labelHalo)
        const font = (layer as { layout: { 'text-font': string[] } }).layout['text-font']
        expect(font[0]).toMatch(/^Noto Sans/)
      }
      expect(style.layers.find((l) => l.id === 'road-label')).toMatchObject({ 'source-layer': 'transportation_name' })
      expect(style.layers.find((l) => l.id === 'place-label')).toMatchObject({ 'source-layer': 'place' })
    }
  })

  it('draws labels above roads', () => {
    const ids = buildMapStyle(light).layers.map((l) => l.id)
    expect(ids.indexOf('place-label')).toBeGreaterThan(ids.indexOf('road'))
    expect(ids.indexOf('road-label')).toBeGreaterThan(ids.indexOf('road'))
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
    root.style.setProperty('--color-map-label', '#666666')
    root.style.setProperty('--color-map-label-halo', '#777777')
    root.style.setProperty('--color-ink', '#888888')
    expect(readMapColors()).toEqual({
      land: '#111111',
      water: '#222222',
      road: '#333333',
      route: '#444444',
      routeEstimate: '#555555',
      label: '#666666',
      labelHalo: '#777777',
      transport: '#888888',
    })
  })
})

describe('transportLayers', () => {
  it('draws flights solid and other transport dashed, all in the transport color, with a label layer', () => {
    const layers = transportLayers(light)
    expect(layers.map((l) => l.id)).toEqual(['transport-arc', 'transport-line', 'transport-label'])
    for (const layer of layers) expect(JSON.stringify(layer.paint)).toContain(light.transport)
    expect(layers[0].paint).not.toHaveProperty('line-dasharray')
    expect(layers[1].paint).toHaveProperty('line-dasharray')
  })
})
