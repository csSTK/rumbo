import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(process.cwd(), 'src')

function walk(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), ext) : e.name.endsWith(ext) && !e.name.includes('.test.') ? [join(dir, e.name)] : [],
  )
}

const tsx = walk(src, '.tsx').map((f) => readFileSync(f, 'utf8'))

function escape(cls: string): string {
  return cls.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
}

// The opening tags of every <button> and every element carrying aria-disabled.
const buttonTags = tsx.flatMap((s) => [...s.matchAll(/<button\b[^>]*?>/g)].map((m) => m[0]))
const ariaDisabledTags = tsx.flatMap((s) => [...s.matchAll(/<[a-zA-Z][^<>]*?aria-disabled[^<>]*?>/g)].map((m) => m[0]))

function onTag(tags: string[], cls: string): boolean {
  const re = new RegExp(`(?<![\\w-])${escape(cls)}(?![\\w-])`)
  return tags.some((t) => re.test(t))
}

interface Press {
  file: string
  selector: string
}

function pressRules(): Press[] {
  const out: Press[] = []
  for (const file of walk(src, '.css')) {
    const css = readFileSync(file, 'utf8')
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!m[2].includes('scale(var(--press-scale))')) continue
      for (const raw of m[1].split(',')) {
        const selector = raw.trim().replace(/^\/\*.*?\*\/\s*/s, '')
        if (selector.includes(':active')) out.push({ file: file.slice(src.length + 1), selector })
      }
    }
  }
  return out
}

// The class of the pressed element: the last compound before ':active'.
function pressedClasses(selector: string): string[] {
  const head = selector.slice(0, selector.indexOf(':active'))
  const compound = head.split(/[\s>+~]+/).pop() ?? ''
  return [...compound.matchAll(/\.([\w-]+)/g)].map((m) => m[1])
}

describe('press scale on disable-able controls', () => {
  const rules = pressRules()

  it('scans press rules', () => {
    expect(rules.length).toBeGreaterThan(50)
  })

  it('never scales a disabled <button> on press', () => {
    const unguarded = rules.filter(({ selector }) => {
      if (/:not\(:disabled\)|:not\(\[aria-disabled=['"]true['"]\]\)|:disabled/.test(selector)) return false
      return pressedClasses(selector).some((c) => onTag(buttonTags, c))
    })
    expect(unguarded.map((r) => `${r.file}: ${r.selector}`)).toEqual([])
  })

  it('never scales an aria-disabled control on press', () => {
    const unguarded = rules.filter(({ selector }) => {
      if (/:not\(\[aria-disabled=['"]true['"]\]\)/.test(selector)) return false
      return pressedClasses(selector).some((c) => onTag(ariaDisabledTags, c))
    })
    expect(unguarded.map((r) => `${r.file}: ${r.selector}`)).toEqual([])
  })
})
