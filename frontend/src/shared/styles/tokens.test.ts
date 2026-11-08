/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(process.cwd(), 'src')

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : [],
  )
}

function read(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

const tokens = read(join(src, 'shared/styles/tokens.css'))
const base = read(join(src, 'shared/styles/base.css'))

describe('design tokens', () => {
  it('defines light and dark color tokens', () => {
    expect(tokens).toContain('--color-bg:')
    expect(tokens).toContain('--color-ink:')
    expect(tokens).toMatch(/prefers-color-scheme:\s*dark/)
  })

  it('puts Plus Jakarta Sans first in the font stack', () => {
    expect(tokens).toMatch(/--font-sans:\s*'Plus Jakarta Sans',/)
  })

  it('defines type, space, radius, duration and easing tokens', () => {
    for (const name of ['--font-sans', '--text-display-size', '--color-surface-glass', '--shadow-float', '--space-7', '--radius-sheet', '--duration-base', '--ease-out', '--press-scale']) {
      expect(tokens).toContain(`${name}:`)
    }
  })

  it('base styles set body background and color from tokens and collapse motion', () => {
    expect(base).toMatch(/background:\s*var\(--color-bg\)/)
    expect(base).toMatch(/color:\s*var\(--color-ink\)/)
    expect(base).toMatch(/prefers-reduced-motion:\s*reduce/)
  })

  it('feature and app CSS use no hardcoded colors, sizes or durations', () => {
    const files = [...cssFiles(join(src, 'features')), ...cssFiles(join(src, 'app'))]
    expect(files.length).toBeGreaterThan(0)
    for (const path of files) {
      const css = read(path)
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
      expect(stripped, path).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(stripped, path).not.toMatch(/\b(rgb|rgba|hsl|hsla|oklch)\(/)
      expect(stripped, path).not.toMatch(/\d(px|rem|em|ms)\b/)
      expect(stripped, path).not.toMatch(/cubic-bezier\(/)
    }
  })
})
