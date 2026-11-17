import { describe, expect, it } from 'vitest'
import type { JournalPhoto } from './api'
import { layoutDay, orientationOf, type PhotoInput } from './photobookLayout'

type P = Pick<JournalPhoto, 'id' | 'width' | 'height' | 'taken_at' | 'caption' | 'created_at'>

const L = 4000
const S = 3000
function photo(id: string, o: 'l' | 'p' | 's' = 'l', extra: Partial<P> = {}): PhotoInput {
  const [width, height] = o === 'l' ? [L, S] : o === 'p' ? [S, L] : [S, S]
  return { id, width, height, taken_at: null, caption: null, created_at: `2026-05-01T10:00:${id.padStart(2, '0').slice(-2)}Z`, ...extra } as P
}
const many = (n: number, o: 'l' | 'p' | 's' = 'l') => Array.from({ length: n }, (_, i) => photo(String(i + 1), o))
const ids = (pages: ReturnType<typeof layoutDay>) => pages.flatMap((p) => p.slots.map((s) => s.photoId))

describe('orientationOf', () => {
  it('classifies by aspect', () => {
    expect(orientationOf(photo('1', 'l'))).toBe('landscape')
    expect(orientationOf(photo('1', 'p'))).toBe('portrait')
    expect(orientationOf(photo('1', 's'))).toBe('square')
  })
})

describe('layoutDay page counts and layouts (table)', () => {
  const table: [number, number[], string[]][] = [
    [0, [0], ['text']],
    [1, [1], ['hero']],
    [2, [2], ['pair']],
    [3, [3], ['one-two']],
    [4, [4], ['grid']],
    [5, [3, 2], ['one-two', 'pair']],
    [6, [3, 3], ['one-two', 'one-two']],
    [7, [4, 3], ['grid', 'one-two']],
    [8, [4, 4], ['grid', 'grid']],
    [9, [3, 3, 3], ['one-two', 'one-two', 'one-two']],
  ]
  it.each(table)('%i photos', (n, sizes, layouts) => {
    const pages = layoutDay(many(n))
    expect(pages.map((p) => p.slots.length)).toEqual(sizes)
    expect(pages.map((p) => p.layout)).toEqual(layouts)
    expect(pages.every((p) => p.slots.length <= 4)).toBe(true)
    expect(ids(pages)).toEqual(many(n).map((p) => p.id))
  })
})

describe('layoutDay text block', () => {
  it('only the first page carries the text', () => {
    expect(layoutDay(many(9)).map((p) => p.showText)).toEqual([true, false, false])
    expect(layoutDay([]).map((p) => p.showText)).toEqual([true])
  })
})

describe('layoutDay orientation awareness', () => {
  it('lays two landscapes stacked and others side by side', () => {
    const wide = layoutDay(many(2, 'l'))[0]
    expect(wide.direction).toBe('column')
    const tall = layoutDay(many(2, 'p'))[0]
    expect(tall.direction).toBe('row')
    const mixed = layoutDay([photo('1', 'l'), photo('2', 'p')])[0]
    expect(mixed.direction).toBe('row')
  })

  it('uses a tall lead slot for a portrait lead and a wide one for a landscape lead', () => {
    expect(layoutDay([photo('1', 'p'), photo('2', 'l'), photo('3', 'l')])[0].slots.map((s) => s.fit)).toEqual(['portrait', 'square', 'square'])
    expect(layoutDay([photo('1', 'l'), photo('2', 'p'), photo('3', 'p')])[0].slots.map((s) => s.fit)).toEqual(['landscape', 'square', 'square'])
  })

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])('never puts a portrait in a landscape-only slot (%i photos, mixed)', (n) => {
    const photos = Array.from({ length: n }, (_, i) => photo(String(i + 1), i % 3 === 0 ? 'p' : i % 3 === 1 ? 'l' : 's'))
    const byId = new Map(photos.map((p) => [p.id, p]))
    for (const page of layoutDay(photos))
      for (const slot of page.slots) if (slot.fit === 'landscape') expect(orientationOf(byId.get(slot.photoId)!)).not.toBe('portrait')
  })

  it('never puts a portrait in a landscape-only slot for all-portrait days', () => {
    for (let n = 1; n <= 9; n++)
      for (const page of layoutDay(many(n, 'p'))) expect(page.slots.every((s) => s.fit !== 'landscape')).toBe(true)
  })
})

describe('layoutDay ordering and determinism', () => {
  it('sorts by taken_at, then upload order, undated last', () => {
    const photos = [
      photo('a', 'l', { taken_at: null, created_at: '2026-05-01T10:00:00Z' }),
      photo('b', 'l', { taken_at: '2026-05-01T12:00:00Z', created_at: '2026-05-01T10:00:05Z' }),
      photo('c', 'l', { taken_at: '2026-05-01T09:00:00Z', created_at: '2026-05-01T10:00:09Z' }),
      photo('d', 'l', { taken_at: '2026-05-01T09:00:00Z', created_at: '2026-05-01T10:00:01Z' }),
    ]
    expect(ids(layoutDay(photos))).toEqual(['d', 'c', 'b', 'a'])
  })

  it('keeps input order when every key ties', () => {
    const same = ['x', 'y', 'z'].map((id) => photo(id, 'l', { created_at: '2026-05-01T10:00:00Z' }))
    expect(ids(layoutDay(same))).toEqual(['x', 'y', 'z'])
  })

  it('yields identical pages for identical input and does not mutate it', () => {
    const photos = many(7).reverse()
    const copy = structuredClone(photos)
    expect(layoutDay(photos)).toEqual(layoutDay(structuredClone(photos)))
    expect(photos).toEqual(copy)
  })

  it('carries captions into slots', () => {
    const [page] = layoutDay([photo('1', 'l', { caption: 'Sunrise' })])
    expect(page.slots[0].caption).toBe('Sunrise')
  })
})
