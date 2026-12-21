import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(process.cwd(), 'src')
const css = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? css(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : [],
  )

describe('shared switch style', () => {
  it('defines the track and knob once, in shared/ui/switch.css', () => {
    const defining = css(src).filter((f) => /appearance:\s*none/.test(readFileSync(f, 'utf8')) && /\bswitch\b[^{]*::after/.test(readFileSync(f, 'utf8')))
    expect(defining.map((f) => f.slice(src.length + 1))).toEqual(['shared/ui/switch.css'])
  })
})
