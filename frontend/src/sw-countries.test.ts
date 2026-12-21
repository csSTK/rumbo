import { describe, expect, it } from 'vitest'
import { countriesPlugins, isCountriesChunk, type CountriesCache } from './sw-countries'

const ORIGIN = 'https://rumbo.example'

describe('isCountriesChunk', () => {
  it('matches the hashed countries chunk of the own origin', () => {
    expect(isCountriesChunk(new URL(`${ORIGIN}/assets/countries110m-BvX9_a1.js`), ORIGIN)).toBe(true)
  })
  it('ignores other files and other origins', () => {
    expect(isCountriesChunk(new URL(`${ORIGIN}/assets/index-abc.js`), ORIGIN)).toBe(false)
    expect(isCountriesChunk(new URL(`${ORIGIN}/assets/countries110m-abc.js.map`), ORIGIN)).toBe(false)
    expect(isCountriesChunk(new URL('https://evil.example/assets/countries110m-abc.js'), ORIGIN)).toBe(false)
  })
})

describe('countries cache plugin', () => {
  it('deletes older hashed versions after a new one is stored', async () => {
    const entries = new Map<string, Request>()
    for (const h of ['old1', 'old2', 'new']) entries.set(h, new Request(`${ORIGIN}/assets/countries110m-${h}.js`))
    const cache: CountriesCache = {
      keys: async () => [...entries.values()],
      delete: async (r) => [...entries].some(([k, v]) => v.url === r.url && entries.delete(k)),
    }
    const [plugin] = countriesPlugins(async () => cache)
    await plugin.cacheDidUpdate({ request: entries.get('new')! })
    expect([...entries.keys()]).toEqual(['new'])
  })
})
