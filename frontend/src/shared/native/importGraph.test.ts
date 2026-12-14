import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Static imports only: `import x from`, `import 'x'`, `export ... from`. Dynamic `import('x')` is not eager.
const STATIC_IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"();]*?\s+from\s+)?['"]([^'"]+)['"]/g
const SRC = resolve(__dirname, '../..')

function resolveFile(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function eagerGraph(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>()
  const packages = new Set<string>()
  const queue = [entry]
  while (queue.length) {
    const file = queue.pop()!
    if (files.has(file)) continue
    files.add(file)
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(STATIC_IMPORT)) {
      const spec = match[1]
      if (spec.startsWith('.')) {
        const target = resolveFile(file, spec)
        if (target && /\.[cm]?[jt]sx?$/.test(target)) queue.push(target)
      } else {
        packages.add(spec)
      }
    }
  }
  return { files, packages }
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (/\.[jt]sx?$/.test(name) && !/\.test\.[jt]sx?$/.test(name)) out.push(full)
  }
  return out
}

describe('Capacitor in the web bundle', () => {
  it('is not in the eager import graph of the web entry', { timeout: 60_000 }, () => {
    const { files, packages } = eagerGraph(join(SRC, 'main.tsx'))
    expect(files.size).toBeGreaterThan(20)
    expect([...packages].filter((p) => p.startsWith('@capacitor/'))).toEqual([])
  })

  it('is imported only inside src/shared/native', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !file.startsWith(join(SRC, 'shared/native')))
      .filter((file) => /['"]@capacitor\//.test(readFileSync(file, 'utf8')))
    expect(offenders).toEqual([])
  })

  it('is only imported dynamically inside src/shared/native', () => {
    const offenders = sourceFiles(join(SRC, 'shared/native')).filter((file) =>
      /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]@capacitor\//m.test(readFileSync(file, 'utf8')),
    )
    expect(offenders).toEqual([])
  })
})
