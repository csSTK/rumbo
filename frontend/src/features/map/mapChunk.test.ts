// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

/** Module specifiers of value (non-type) static imports, also multi-line ones. */
export function valueImports(text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(/^import\s+(?!type\b)[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/gm)) found.push(m[1])
  return found
}

describe('valueImports', () => {
  it('finds multi-line value imports and skips type imports', () => {
    const text = "import {\n  Map,\n  Marker,\n} from 'maplibre-gl'\nimport type { X } from 'maplibre-gl'\nimport type {\n  Y,\n} from '../map/TripMap'\n"
    expect(valueImports(text)).toEqual(['maplibre-gl'])
  })
})

describe('map chunk', () => {
  it('is only loaded through dynamic import (own chunk, not in the entry)', () => {
    const src = join(__dirname, '..', '..')
    for (const file of sources(src)) {
      if (file.includes(join('features', 'map'))) continue
      const specs = valueImports(readFileSync(file, 'utf8'))
      expect(specs, file).not.toContain('maplibre-gl')
      expect(specs.filter((x) => x.endsWith('map/TripMap')), file).toEqual([])
    }
  })

  it('keeps every chunk that passes the size warning in the precache', () => {
    const text = readFileSync(join(__dirname, '..', '..', '..', 'vite.config.ts'), 'utf8')
    const limit = Number(/chunkSizeWarningLimit:\s*(\d+)/.exec(text)?.[1])
    const maxBytes = Number(/maximumFileSizeToCacheInBytes:\s*([\d* ]+)/.exec(text)?.[1]?.split('*').reduce((a, b) => a * Number(b), 1))
    expect(limit).toBeGreaterThanOrEqual(1100)
    expect(maxBytes).toBeGreaterThanOrEqual(limit * 1000)
    expect(text).toMatch(/globPatterns:\s*\[[^\]]*js/)
  })
})
