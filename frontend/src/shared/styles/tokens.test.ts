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
    expect(tokens).toMatch(/color-scheme:\s*light dark;/)
    expect(tokens).toContain('light-dark(')
  })

  it('puts Plus Jakarta Sans first in the font stack', () => {
    expect(tokens).toMatch(/--font-sans:\s*'Plus Jakarta Sans',/)
  })

  it('defines type, space, radius, duration and easing tokens', () => {
    for (const name of ['--font-sans', '--text-display-size', '--color-surface-glass', '--shadow-float', '--space-7', '--radius-sheet', '--duration-base', '--ease-out', '--press-scale', '--size-rail']) {
      expect(tokens).toContain(`${name}:`)
    }
  })

  it('base styles set body background and color from tokens and collapse motion', () => {
    expect(base).toMatch(/background:\s*var\(--color-bg\)/)
    expect(base).toMatch(/color:\s*var\(--color-ink\)/)
    expect(base).toMatch(/prefers-reduced-motion:\s*reduce/)
  })

  it('defines an increasing z-index layer scale', () => {
    const layers = ['--z-raised', '--z-raised-high', '--z-sheet', '--z-toast', '--z-toast-high', '--z-dialog'].map((name) => {
      const m = new RegExp(`${name}:\\s*(\\d+);`).exec(tokens)
      expect(m, name).toBeTruthy()
      return Number(m![1])
    })
    expect([...layers].sort((a, b) => a - b)).toEqual(layers)
    expect(new Set(layers).size).toBe(layers.length)
  })

  it('feature, app and shared CSS set z-index only from the layer scale', () => {
    const sharedFiles = cssFiles(join(src, 'shared')).filter((path) => !path.startsWith(join(src, 'shared', 'styles') + '/'))
    // Collect every offender before asserting, so one run lists all of them (not just the first file).
    const offenders: string[] = []
    for (const path of [...cssFiles(join(src, 'features')), ...cssFiles(join(src, 'app')), ...sharedFiles]) {
      const stripped = read(path).replace(/\/\*[\s\S]*?\*\//g, '')
      for (const m of stripped.matchAll(/z-index:\s*([^;]+);/g)) {
        if (!/^var\(--z-[\w-]+\)$/.test(m[1].trim())) offenders.push(`${path}: z-index: ${m[1].trim()}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('fixed-position backdrops declare a z-index from the scale', () => {
    const sharedFiles = cssFiles(join(src, 'shared')).filter((path) => !path.startsWith(join(src, 'shared', 'styles') + '/'))
    let found = 0
    const offenders: string[] = []
    for (const path of [...cssFiles(join(src, 'features')), ...cssFiles(join(src, 'app')), ...sharedFiles]) {
      const stripped = read(path).replace(/\/\*[\s\S]*?\*\//g, '')
      for (const m of stripped.matchAll(/([^{};]*backdrop[^{};]*)\{([^{}]*)\}/g)) {
        if (!/position:\s*fixed/.test(m[2])) continue
        found++
        if (!/z-index:\s*var\(--z-[\w-]+\)/.test(m[2])) offenders.push(`${path} ${m[1].trim()}`)
      }
    }
    expect(offenders).toEqual([])
    expect(found).toBeGreaterThanOrEqual(4)
  })

  it('backdrops of dialogs and sheets sit on the dialog layer', () => {
    // .sheet-backdrop is shared by the create-trip sheet and the share dialog; no per-feature override.
    expect(read(join(src, 'features/trips/create-trip-sheet.css'))).toMatch(/\.sheet-backdrop\s*\{[^}]*z-index:\s*var\(--z-dialog\)/)
    expect(read(join(src, 'features/sharing/sharing.css'))).not.toMatch(/z-index/)
  })

  it('feature, app and shared CSS (except shared/styles) use no hardcoded colors, sizes or durations', () => {
    const sharedFiles = cssFiles(join(src, 'shared')).filter((path) => !path.startsWith(join(src, 'shared', 'styles') + '/'))
    const files = [...cssFiles(join(src, 'features')), ...cssFiles(join(src, 'app')), ...sharedFiles]
    expect(files.length).toBeGreaterThan(0)
    // Every file is checked and every hit listed (one "path: value" line each), not just the first file.
    const patterns = [/#[0-9a-fA-F]{3,8}\b/, /\b(rgb|rgba|hsl|hsla|oklch|color-mix)\(/, /\d(px|rem|em|ms)\b/, /cubic-bezier\(/]
    const offenders: string[] = []
    for (const path of files) {
      const stripped = read(path).replace(/\/\*[\s\S]*?\*\//g, '')
      for (const pattern of patterns) {
        for (const m of stripped.matchAll(new RegExp(pattern.source, 'g'))) offenders.push(`${path}: ${m[0]}`)
      }
    }
    expect(offenders).toEqual([])
  })
})

function block(css: string, open: RegExp): Record<string, string> {
  const m = open.exec(css)
  if (!m) return {}
  const start = css.indexOf('{', m.index) + 1
  let depth = 1
  let i = start
  while (depth > 0 && i < css.length) {
    if (css[i] === '{') depth++
    else if (css[i] === '}') depth--
    i++
  }
  const out: Record<string, string> = {}
  for (const d of css.slice(start, i - 1).matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[d[1]] = d[2].trim().replace(/\s+/g, ' ')
  return out
}

// Color tokens are light-dark(light, dark) pairs on :root. Resolve them for one scheme.
const LIGHT_DARK = /light-dark\((rgb\([^)]*\)|#[0-9a-fA-F]+)\s*,\s*(rgb\([^)]*\)|#[0-9a-fA-F]+)\)/g
function resolved(raw: Record<string, string>, scheme: 'light' | 'dark'): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(raw)) {
    out[name] = value.replace(LIGHT_DARK, (_m, light: string, dark: string) => (scheme === 'light' ? light : dark))
  }
  return out
}

const root = block(tokens, /:root\s*\{/)
const light = resolved(root, 'light')
const dark = resolved(root, 'dark')

// Values listed in docs/DESIGN.md (alpha colors as rgb(r g b / a%)).
const lightExpected: Record<string, string> = {
  '--color-ink': '#0f2530',
  '--color-ink-muted': '#4a6470',
  '--color-ink-inverse-muted': '#a9bec7',
  '--color-ink-inverse': '#ffffff',
  '--color-accent': '#0b6e8f',
  '--color-pop': '#ff6b4a',
  '--color-surface-glass': 'rgb(255 255 255 / 86%)',
  '--color-surface-glass-soft': 'rgb(255 255 255 / 72%)',
  '--color-surface-tint': '#e6f1f4',
  '--color-bar': 'rgb(15 37 48 / 92%)',
  '--color-map-land': '#e4eee6',
  '--color-map-water': '#bfdde6',
  '--color-map-road': '#ffffff',
  '--color-map-label': '#34505c',
  '--color-map-label-halo': '#eef4f1',
  '--color-preview-land': '#e4eee6',
  '--color-warning-bg': '#fff1e0',
  '--color-warning-ink': '#6b3a0e',
  '--color-danger-bg': '#ffe6df',
  '--color-danger-ink': '#a33a1e',
  '--color-success-bg': '#dcefe6',
  '--color-success-ink': '#0f5a3e',
  '--color-scrim': 'rgb(15 37 48 / 32%)',
  '--radius-sheet': '1.75rem',
  '--radius-bar': '1.375rem',
  '--radius-control': '0.875rem',
  '--shadow-float': '0 1.25rem 2.5rem rgb(15 37 48 / 12%)',
  '--blur-glass': 'blur(1.5rem)',
  '--blur-glass-soft': 'blur(1rem)',
  '--blur-bar': 'blur(1.25rem)',
  '--text-display-size': '1.625rem',
  '--text-display-weight': '800',
  '--text-display-tracking': '-0.03em',
  '--text-code-tracking': '0.3em',
  '--text-title-size': '1.25rem',
  '--text-title-weight': '700',
  '--text-body-size': '0.9375rem',
  '--text-body-weight': '500',
  '--text-label-size': '0.8125rem',
  '--text-label-weight': '600',
  '--text-caption-size': '0.75rem',
  '--text-caption-weight': '600',
  '--space-1': '0.25rem',
  '--space-2': '0.375rem',
  '--space-3': '0.5rem',
  '--space-4': '0.625rem',
  '--space-5': '0.75rem',
  '--space-6': '0.875rem',
  '--space-7': '1rem',
  '--space-8': '1.125rem',
  '--space-9': '1.5rem',
  '--space-10': '2rem',
}

const darkExpected: Record<string, string> = {
  '--color-ink': '#e8f1f4',
  '--color-ink-muted': '#9db3bc',
  '--color-ink-inverse': '#e8f1f4',
  '--color-accent': '#4fb3d4',
  '--color-pop': '#ff8466',
  '--color-surface-glass': 'rgb(16 30 38 / 82%)',
  '--color-preview-land': '#1d3a47',
  '--color-surface-tint': '#16303b',
  '--color-map-land': '#0f1b20',
  '--color-map-water': '#0b2a35',
  '--color-map-road': '#1e3440',
  '--color-map-label': '#c3d4da',
  '--color-map-label-halo': '#0f1b20',
  '--color-scrim': 'rgb(0 0 0 / 45%)',
}

describe('design token values (docs/DESIGN.md)', () => {
  it('tab bar height token --size-bar matches docs/DESIGN.md', () => {
    expect(root['--size-bar']).toBe('4rem')
  })

  it('tab bar clearance token --size-bar-clearance matches docs/DESIGN.md', () => {
    expect(root['--size-bar-clearance']).toBe(
      'calc(var(--size-bar) + var(--space-5) * 2 + env(safe-area-inset-bottom))',
    )
  })

  it('light values match', () => {
    for (const [name, value] of Object.entries(lightExpected)) expect(light[name], name).toBe(value)
  })

  it('dark values match (resolved from light-dark)', () => {
    for (const [name, value] of Object.entries(darkExpected)) expect(dark[name], `dark ${name}`).toBe(value)
  })

  it('declares each dark-varying token once, not once per dark selector', () => {
    for (const name of ['--color-bg', '--color-ink', '--color-pop', '--color-scrim', '--shadow-float', '--shadow-focus']) {
      expect(tokens.match(new RegExp(`${name}:`, 'g'))?.length ?? 0, name).toBe(1)
    }
  })

  it('OS scheme and data-theme both work through color-scheme, with no duplicated palette', () => {
    expect(tokens).toMatch(/:root\s*\{\s*color-scheme:\s*light dark;/)
    expect(tokens).toMatch(/:root\[data-theme='dark'\]\s*\{\s*color-scheme:\s*dark;\s*\}/)
    expect(tokens).toMatch(/:root\[data-theme='light'\]\s*\{\s*color-scheme:\s*light;\s*\}/)
    expect(tokens).not.toMatch(/prefers-color-scheme/)
  })

  it('registers every light-dark color token as <color>, so scripts read a resolved color', () => {
    const colorTokens = Object.entries(root)
      .filter(([name, value]) => name.startsWith('--color-') && value.includes('light-dark('))
      .map(([name]) => name)
    expect(colorTokens).toContain('--color-map-land')
    expect(colorTokens).toContain('--color-accent')
    expect(colorTokens).toContain('--color-ink-muted')
    for (const name of colorTokens) {
      expect(tokens, name).toMatch(new RegExp(`@property ${name} \\{\\s*syntax: '<color>';\\s*inherits: true;`))
    }
  })

  it('glass tokens exist with blur', () => {
    expect(light['--blur-glass']).toMatch(/^blur\(/)
    expect(light['--color-surface-glass']).toBeTruthy()
    expect(light['--color-glass-border']).toBeTruthy()
  })
})

function luminance(hex: string): number {
  const n = hex.replace('#', '')
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(n.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('start page contrast', () => {
  const css = read(join(src, 'features/home/home.css')).replace(/\/\*[\s\S]*?\*\//g, '')
  const colorOf = (selector: string) => new RegExp(`${selector}\\s*\\{[^}]*?color:\\s*var\\((--[\\w-]+)\\)`).exec(css)?.[1]

  it.each([
    ['tagline', '\\.home__title'],
    ['subline', '\\.home__subline'],
  ])('%s has at least 4.5:1 against the background in light and dark', (_n, selector) => {
    const token = colorOf(selector)
    expect(token).toBeTruthy()
    for (const theme of [light, dark]) {
      expect(contrast(theme[token!], theme['--color-bg'])).toBeGreaterThanOrEqual(4.5)
    }
  })
})

describe('self-hosted font', () => {
  const fonts = read(join(src, 'shared/styles/fonts.css'))

  it('declares Plus Jakarta Sans 400-800 with font-display swap and no remote URL', () => {
    for (const w of [400, 500, 600, 700, 800]) expect(fonts).toMatch(new RegExp(`font-weight:\\s*${w};`))
    expect(fonts.match(/@font-face/g)?.length).toBe(5)
    expect(fonts.match(/font-display:\s*swap/g)?.length).toBe(5)
    expect(fonts).not.toMatch(/https?:\/\//)
    expect(read(join(src, 'index.css'))).toContain('fonts.css')
  })
})

describe('box-sizing reset', () => {
  it('sets border-box globally in base.css and no feature css overrides it', () => {
    expect(base).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{[^}]*box-sizing:\s*border-box;/)
    for (const file of cssFiles(join(src, 'features'))) expect(read(file), file).not.toContain('box-sizing')
  })
})
