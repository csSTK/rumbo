// @ts-expect-error untyped .mjs script
import { fsBackendPaths, fsTests } from './fsTests.mjs'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Real-tree scans are I/O bound (see the repo test below).
const SCAN_TIMEOUT = 60_000

describe('fsTests', () => {
  it('finds tests that import fs directly or through a helper, and skips the rest', () => {
    const root = mkdtempSync(join(tmpdir(), 'fstests-'))
    mkdirSync(join(root, 'src', 'test'), { recursive: true })
    writeFileSync(join(root, 'src', 'test', 'helper.ts'), "import { readFileSync } from 'node:fs'\n")
    writeFileSync(join(root, 'src', 'plain.ts'), 'export const a = 1\n')
    writeFileSync(join(root, 'src', 'direct.test.ts'), "import fs from 'fs'\n")
    writeFileSync(join(root, 'src', 'viaHelper.test.ts'), "import { x } from './test/helper'\n")
    writeFileSync(join(root, 'src', 'pure.test.ts'), "import { a } from './plain'\n")
    expect(fsTests(root)).toEqual(['src/direct.test.ts', 'src/viaHelper.test.ts'])
  })
})

describe('fsTests on this repo', () => {
  it('runs every noHardcodedStrings test and the scanner test through the scripts/hardcodedStrings helper', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const found: string[] = fsTests(root)
    expect(found).toContain('scripts/hardcodedStrings.test.ts')
    expect(found).toContain('src/test/noHardcodedStrings.home.test.ts')
    expect(found.filter((f) => f.includes('noHardcodedStrings.')).length).toBeGreaterThanOrEqual(13)
    // The first scan of the real tree reads ~900 files (5 s and more on a loaded machine; later calls reuse the read), so the
    // 5 s default is not enough; 60 s is a generous bound, not an expected duration.
  }, SCAN_TIMEOUT)
})

describe('fsBackendPaths', () => {
  const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const repoRoot = resolve(frontendRoot, '..')

  it('lists the backend files that fs-reading files reference, and skips files without fs', () => {
    const root = mkdtempSync(join(tmpdir(), 'fsbackend-'))
    mkdirSync(join(root, 'src'), { recursive: true })
    // The UP constant keeps this file's own source free of the literal the scan looks for.
    const UP = '..'
    writeFileSync(join(root, 'src', 'reads.test.ts'), `import { readFileSync } from 'node:fs'\nreadFileSync(resolve(process.cwd(), '${UP}/backend/src/a/b.py'), 'utf8')\n`)
    writeFileSync(join(root, 'src', 'plain.test.ts'), `const x = '${UP}/backend/src/not/read.py'\n`)
    expect(fsBackendPaths(root)).toEqual(['backend/src/a/b.py'])
  })

  it('also lists repo-root files such as the README that fs-reading files read, and skips frontend-relative paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'fsrepo-'))
    mkdirSync(join(root, 'src'), { recursive: true })
    const UP = '..'
    writeFileSync(
      join(root, 'src', 'readme.test.ts'),
      `import { readFileSync } from 'node:fs'\nread('${UP}/README.md')\nread('${UP}/backend/src/a/b.py')\nread('${UP}/deeper/x.md')\n`,
    )
    writeFileSync(join(root, 'src', 'nofs.test.ts'), `read('${UP}/OTHER.md')\n`)
    expect(fsBackendPaths(root)).toEqual(['README.md', 'backend/src/a/b.py'])
  })

  it('is listed in the frontend path filter of ci.yml', { timeout: SCAN_TIMEOUT }, () => {
    const ci = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
    const frontendFilter = ci.slice(ci.indexOf('            frontend:'), ci.indexOf('            docker:'))
    const paths = fsBackendPaths(frontendRoot)
    expect(paths).toContain('backend/src/rumbo/checklist/categories.py')
    expect(paths).toContain('backend/src/rumbo/pois/emission_stickers.py')
    expect(paths).toContain('backend/src/rumbo/assistant/tools/*.py')
    expect(frontendFilter).toContain("- 'backend/src/rumbo/assistant/tools/*.py'")
    expect(paths).toContain('README.md')
    expect(frontendFilter).toContain("- 'README.md'")
    for (const path of paths) {
      expect(frontendFilter).toContain(`- '${path}'`)
    }
  })
})
