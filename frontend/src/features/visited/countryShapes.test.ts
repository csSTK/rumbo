// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadCountryShapes } from './countryShapes'

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

describe('loadCountryShapes', () => {
  it('gives every feature a two-letter code and a name, with unique codes and no -99', async () => {
    const { features } = await loadCountryShapes()
    expect(features.length).toBeGreaterThan(150)
    const codes = features.map((f) => f.properties.code)
    for (const f of features) {
      expect(f.properties.code, f.properties.name).toMatch(/^[A-Z]{2}$/)
      expect(f.properties.name).not.toBe('')
      expect(['Polygon', 'MultiPolygon']).toContain(f.geometry.type)
    }
    expect(new Set(codes).size).toBe(codes.length)
    expect(JSON.stringify(features.map((f) => f.properties))).not.toContain('-99')
  })

  it('has the countries whose Natural Earth ISO code is -99 and Kosovo', async () => {
    const codes = (await loadCountryShapes()).features.map((f) => f.properties.code)
    for (const code of ['FR', 'NO', 'XK', 'CY', 'SO', 'DE', 'PT']) expect(codes).toContain(code)
  })

  it('is memoised', async () => {
    expect(loadCountryShapes()).toBe(loadCountryShapes())
  })

  it('stays small', () => {
    expect(statSync(join(__dirname, 'countries110m.json')).size).toBeLessThan(300 * 1024)
  })
})

describe('countries chunk', () => {
  const src = join(__dirname, '..', '..')

  it('is never imported statically (own lazy chunk)', () => {
    for (const file of sources(src)) {
      const text = readFileSync(file, 'utf8')
      const statics = [...text.matchAll(/^\s*(?:import|export)\s[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
      const bare = [...text.matchAll(/^import\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
      expect([...statics, ...bare].filter((s) => s.includes('countries110m')), file).toEqual([])
    }
    expect(readFileSync(join(__dirname, 'countryShapes.ts'), 'utf8')).toMatch(/import\('\.\/countries110m\.json'\)/)
  })

  it('is kept out of the Workbox precache', () => {
    const config = readFileSync(join(src, '..', 'vite.config.ts'), 'utf8')
    const ignores = /globIgnores:\s*\[([^\]]*)\]/.exec(config)?.[1] ?? ''
    expect(ignores).toContain('countries110m')
  })
})
