import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// Language behavior must work for every language in LANGUAGES: no `startsWith('de')` or `=== 'de'`
// branches in production code. Use a language -> data map or an Intl API instead.
const SRC = join(__dirname, '../..')
const ROOTS = ['features', 'shared']
const DE_BRANCH = /startsWith\(\s*['"`]de['"`]|(?:[!=]==?)\s*['"`]de(?:-[A-Za-z]+)?['"`]|['"`]de['"`]\s*[!=]==?/

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

describe('language branches', () => {
  it('finds no German-only branch in features and shared', () => {
    const hits = ROOTS.flatMap((root) => sources(join(SRC, root))).flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, i) => (DE_BRANCH.test(line) ? [`${relative(SRC, file)}:${i + 1}: ${line.trim()}`] : [])),
    )
    expect(hits).toEqual([])
  })

  it('detects the patterns it forbids', () => {
    for (const bad of [`language.startsWith("de")`, `lang === 'de'`, `'de' === lang`, `locale !== "de"`]) {
      expect(DE_BRANCH.test(bad), bad).toBe(true)
    }
    expect(DE_BRANCH.test(`const t = 'deploy' === x`)).toBe(false)
  })
})
