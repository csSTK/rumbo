import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// macOS file systems are case-insensitive, so two files whose paths differ
// only in case (or in one extension) resolve to the same module there. The
// iOS build on a Mac broke on exactly that (Starters.tsx vs starters.ts).

// Extensions that the bundler resolves as modules: `./foo` can mean any of
// them, so `foo.ts` and `foo.tsx` are ambiguous even with identical case.
const MODULE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|json)$/i

function moduleKey(path: string): string {
  // Module files: strip only the last extension, compare case-insensitively.
  // Other files (css, images, ...) keep their extension in the key, so
  // Foo.tsx and foo.css are not a clash while foo.css and Foo.css are.
  if (MODULE_EXTENSIONS.test(path)) {
    return path.replace(/\.[^./]+$/, '').toLowerCase()
  }
  return path.toLowerCase()
}

/** Groups of paths that clash on a case-insensitive file system (groups of 2 or more). */
export function findCaseClashes(paths: readonly string[]): string[][] {
  const groups = new Map<string, string[]>()
  for (const path of paths) {
    const key = moduleKey(path)
    const group = groups.get(key)
    if (group) group.push(path)
    else groups.set(key, [path])
  }
  return [...groups.values()].filter((group) => group.length > 1)
}

function listFiles(dir: string, root: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, root, out)
    else out.push(relative(root, full).split('\\').join('/'))
  }
  return out
}

// Vitest runs from frontend/ (same convention as the other fs-reading tests).
const SRC_DIR = resolve(process.cwd(), 'src')

describe('findCaseClashes', () => {
  it('reports a component and a helper that differ only in case', () => {
    expect(
      findCaseClashes(['features/assistant/Starters.tsx', 'features/assistant/starters.ts']),
    ).toEqual([['features/assistant/Starters.tsx', 'features/assistant/starters.ts']])
  })

  it('reports test files that differ only in case of the stem', () => {
    expect(
      findCaseClashes(['trips/today/PreTrip.test.tsx', 'trips/today/preTrip.test.ts']),
    ).toEqual([['trips/today/PreTrip.test.tsx', 'trips/today/preTrip.test.ts']])
  })

  it('reports same-case module pairs with different extensions', () => {
    expect(findCaseClashes(['lib/foo.ts', 'lib/foo.tsx'])).toEqual([['lib/foo.ts', 'lib/foo.tsx']])
  })

  it('reports directories that differ only in case', () => {
    expect(findCaseClashes(['features/Trips/x.ts', 'features/trips/x.ts'])).toEqual([
      ['features/Trips/x.ts', 'features/trips/x.ts'],
    ])
  })

  it('reports non-module files that differ only in case', () => {
    expect(findCaseClashes(['styles/chat.css', 'styles/Chat.css'])).toEqual([
      ['styles/chat.css', 'styles/Chat.css'],
    ])
  })

  it('allows a module and a stylesheet with the same stem', () => {
    expect(findCaseClashes(['features/indoor/Foo.tsx', 'features/indoor/foo.css'])).toEqual([])
    expect(findCaseClashes(['features/indoor/Foo.tsx', 'features/indoor/Foo.css'])).toEqual([])
    expect(findCaseClashes(['features/indoor/indoor.css', 'features/indoor/IndoorIdeasCard.tsx'])).toEqual([])
  })

  it('allows names that differ in more than case and extension', () => {
    expect(findCaseClashes(['lib/preTripData.ts', 'lib/PreTrip.tsx', 'lib/PreTrip.test.tsx'])).toEqual([])
  })

  it('reports every clashing group, not just the first', () => {
    expect(findCaseClashes(['a/One.ts', 'a/one.tsx', 'b/Two.ts', 'b/two.ts', 'c/three.ts'])).toEqual([
      ['a/One.ts', 'a/one.tsx'],
      ['b/Two.ts', 'b/two.ts'],
    ])
  })
})

describe('frontend/src file names', () => {
  it('has no two files whose paths differ only in case or in the module extension', () => {
    const clashes = findCaseClashes(listFiles(SRC_DIR, SRC_DIR))
    const message = `Files under frontend/src clash on case-insensitive file systems:\n${clashes
      .map((group) => `  - ${group.join(' <-> ')}`)
      .join('\n')}`
    expect(clashes, message).toEqual([])
  })
})
