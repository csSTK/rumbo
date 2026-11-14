// @ts-expect-error untyped .mjs script
import { fsTests } from './fsTests.mjs'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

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
