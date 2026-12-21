import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(process.cwd(), 'src')

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : [],
  )
}

describe('visually hidden text', () => {
  it('has one shared .visually-hidden class in base.css', () => {
    const base = readFileSync(join(src, 'shared/styles/base.css'), 'utf8')
    expect(base).toMatch(/\.visually-hidden\s*\{[^}]*clip-path:\s*inset\(50%\)/)
  })

  it('leaves no per-feature copy of the clipped screen-reader rule', () => {
    const copies = cssFiles(src)
      .filter((f) => !f.endsWith('shared/styles/base.css'))
      .filter((f) => /clip-path:\s*inset\(50%\)/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(src.length + 1))
    expect(copies).toEqual([])
  })

  it('uses none of the removed per-feature class names anywhere in src or e2e', () => {
    const removed = [
      'cheap-links__sr', 'itinerary-skeleton__label', 'transfer__sr', 'chat__sr', 'essentials__sr', 'checklist__sr',
      'planner__sr', 'notifications__sr', 'transport-status__sr', 'server-setup__status', 'bookings__sr', 'stop-row__live',
    ]
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : /\.(tsx?|css)$/.test(e.name) ? [join(dir, e.name)] : [],
      )
    const hits = [...files(src), ...files(join(src, '..', 'e2e'))].flatMap((f) => {
      if (f.endsWith('visuallyHidden.test.ts')) return []
      const text = readFileSync(f, 'utf8')
      return removed.filter((c) => text.includes(c)).map((c) => `${f.slice(src.length + 1)}: ${c}`)
    })
    expect(hits).toEqual([])
  })
})
