// Lists the test files that read sources from disk (fs) instead of importing them. `vitest --changed`
// follows imports only, so these are always run in addition to the affected tests.
// A test qualifies when it imports fs itself or imports a non-test helper that imports fs.
// Usage (from frontend/): node scripts/fsTests.mjs  (one path per line, relative to frontend/)
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const FS_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:node:)?fs(?:\/promises)?['"]/
const REL_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.{1,2}\/[^'"]*)['"]/g
const EXT = /\.(?:[cm]?[jt]sx?)$/
const SKIP = new Set(['node_modules', 'dist', 'android', 'ios', 'e2e', 'e2e-config', 'test-results', '.git'])

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (EXT.test(entry.name)) out.push(full)
  }
  return out
}

// One read pass per root and process: fsTests and fsBackendPaths scan the same tree, and reading ~900 files is the
// whole cost (I/O bound, seconds on a loaded machine). Sources do not change during one process (CLI run or one test file).
const sourceCache = new Map()
function sources(root) {
  let map = sourceCache.get(root)
  if (!map) {
    map = new Map(walk(root).map((file) => [file, readFileSync(file, 'utf8')]))
    sourceCache.set(root, map)
  }
  return map
}

const isTest = (file) => /\.test\.[cm]?[jt]sx?$/.test(file)
const stem = (file) => file.replace(EXT, '')

export function fsTests(root) {
  const source = sources(root)
  const files = [...source.keys()]
  const helperStems = new Set(
    files.filter((file) => !isTest(file) && FS_IMPORT.test(source.get(file))).map(stem),
  )
  return files
    .filter((file) => isTest(file))
    .filter((file) => {
      const text = source.get(file)
      if (FS_IMPORT.test(text)) return true
      for (const match of text.matchAll(REL_IMPORT)) {
        const target = resolve(dirname(file), match[1])
        if (helperStems.has(stem(target)) || helperStems.has(join(target, 'index'))) return true
      }
      return false
    })
    .map((file) => relative(root, file))
    .sort()
}

// Repo-relative backend paths (and repo-root files) that fs-reading files (tests or helpers) read: a path string written relative to
// frontend/ that starts with two dots and then the backend folder. CI's frontend path filter must list each one,
// or a backend-only change skips these tests. Other forms (path.join segments, variables) are not detected: write
// a backend path as one literal.
// Repo-root files (README.md, ...) are detected the same way: a literal `../<name>.<ext>` with no further folder.
const BACKEND_REF = /['"`]\.\.\/(backend\/[^'"`]+|[\w.-]+\.(?:md|ya?ml|json|toml))['"`]/g

export function fsBackendPaths(root) {
  const paths = new Set()
  for (const text of sources(root).values()) {
    if (!FS_IMPORT.test(text)) continue
    for (const match of text.matchAll(BACKEND_REF)) paths.add(match[1])
  }
  return [...paths].sort()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(fsTests(resolve(dirname(fileURLToPath(import.meta.url)), '..')).join('\n'))
}
