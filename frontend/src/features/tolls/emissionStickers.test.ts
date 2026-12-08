import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import de from '../../locales/de/tolls.json'
import en from '../../locales/en/tolls.json'

// Vitest runs from frontend/.
const source = readFileSync(resolve(process.cwd(), '../backend/src/rumbo/pois/emission_stickers.py'), 'utf8')

function backendStickerKeys(): string[] {
  // StickerInfo("key", ...) possibly with the key on the next line.
  return [...new Set([...source.matchAll(/StickerInfo\(\s*"([a-z_]+)"/g)].map((m) => m[1]))].sort()
}

describe('emission sticker catalog', () => {
  it('reads the keys of the backend table', () => {
    expect(backendStickerKeys().length).toBeGreaterThanOrEqual(6)
  })

  it.each([['en', en], ['de', de]] as const)('has a %s name and how-to for every backend sticker key', (_lang, catalog) => {
    const stickers = (catalog as unknown as { lez: { stickers: Record<string, { name?: string; howTo?: string }> } }).lez.stickers
    for (const key of backendStickerKeys()) {
      expect(stickers[key]?.name, `${key} name`).toBeTruthy()
      expect(stickers[key]?.howTo, `${key} howTo`).toBeTruthy()
    }
  })

  it('has no catalog entry without a backend sticker key', () => {
    const keys = backendStickerKeys()
    for (const catalog of [en, de] as unknown as { lez: { stickers: Record<string, unknown> } }[]) {
      expect(Object.keys(catalog.lez.stickers).sort()).toEqual(keys)
    }
  })
})
