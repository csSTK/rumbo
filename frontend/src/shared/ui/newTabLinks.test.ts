import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(process.cwd(), 'src')

function tsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsx(join(dir, e.name)) : /\.tsx$/.test(e.name) && !e.name.includes('.test.') ? [join(dir, e.name)] : [],
  )
}

// Files with target="_blank" that announce the new tab some other way (none today).
const ALLOWED: Record<string, string> = {}

describe('links that open in a new tab', () => {
  it('announce it through NewTabHint or useNewTabLabel', () => {
    const missing = tsx(src)
      .filter((f) => /target=["']_blank["']/.test(readFileSync(f, 'utf8')))
      .filter((f) => !/NewTabHint|useNewTabLabel/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(src.length + 1))
      .filter((f) => !(f in ALLOWED))
    expect(missing).toEqual([])
  })
})
