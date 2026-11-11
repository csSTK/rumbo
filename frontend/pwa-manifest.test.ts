/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { manifest } from './pwa-manifest'

const tokens = readFileSync(join(process.cwd(), 'src/shared/styles/tokens.css'), 'utf8')
const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8')
const metaColor = (scheme: 'light' | 'dark') =>
  new RegExp(`<meta name="theme-color" content="(#[0-9a-fA-F]{6})" media="\\(prefers-color-scheme: ${scheme}\\)"`).exec(html)?.[1]?.toLowerCase()
// Color tokens are light-dark(#light, #dark) on :root.
const lightDark = (name: string, side: 'light' | 'dark') =>
  side === 'light'
    ? new RegExp(`${name}:\\s*light-dark\\((#[0-9a-fA-F]{6}),`).exec(tokens)?.[1]?.toLowerCase()
    : new RegExp(`${name}:\\s*light-dark\\(#[0-9a-fA-F]{6},\\s*(#[0-9a-fA-F]{6})\\)`).exec(tokens)?.[1]?.toLowerCase()
const token = (name: string) => lightDark(name, 'light')

describe('web manifest', () => {
  it('has the installable fields', () => {
    expect(manifest.name).toBe('Rumbo')
    expect(manifest.short_name).toBe('Rumbo')
    expect(manifest.display).toBe('standalone')
    expect(manifest.orientation).toBe('portrait')
    expect(manifest.start_url).toBe('/')
  })

  it('takes theme and background colors from the light design tokens', () => {
    expect(manifest.theme_color?.toLowerCase()).toBe(token('--color-accent'))
    expect(manifest.background_color?.toLowerCase()).toBe(token('--color-bg'))
  })

  it('declares 192 and 512 icons plus a maskable one', () => {
    const icons = manifest.icons ?? []
    expect(icons.some((i) => i.sizes === '192x192' && i.type === 'image/png')).toBe(true)
    expect(icons.some((i) => i.sizes === '512x512' && !i.purpose)).toBe(true)
    expect(icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable')).toBe(true)
  })

  it('index.html theme-color metas match the light accent and dark background tokens', () => {
    expect(metaColor('light')).toBe(token('--color-accent'))
    expect(metaColor('dark')).toBe(lightDark('--color-bg', 'dark'))
  })
})
