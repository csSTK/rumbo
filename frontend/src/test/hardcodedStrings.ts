import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Shared check for "no hard-coded user-visible strings" in the translated folders.
 *
 * `findHardcodedStrings(dirs, allow?)` walks the given directories (paths relative to `frontend/`,
 * e.g. 'src/features/home'), reads every non-test .tsx file and returns one `file:line: text` entry
 * per finding; a test asserts the result is `[]`. It flags
 *   (a) JSX text nodes with 3+ consecutive letters (single- and multi-line), and
 *   (b) aria-label | aria-description | title | placeholder | alt attributes holding a string
 *       literal with letters (`="..."`, `={'...'}`, `={"..."}`).
 * Comments, string and template literals are blanked before the JSX text scan; class names, test
 * ids, imports and identifiers are never looked at. `allow` entries (string = exact match after
 * trim, RegExp = test) skip a finding; the brand "Rumbo" and URL-looking values are always allowed.
 * Known limits: only .tsx is scanned (strings in .ts helpers are not); string props such as
 * `label="..."` or `text="..."` are not checked (only the attributes above); literals inside
 * ternaries or expressions (`{a ? 'Yes' : 'No'}`) are not checked; words under 3 letters ("OK") are
 * ignored; text that starts with a code-looking token (return, const, ",", ")", "=") or contains
 * `=>`, `;`, `&&`, `||`, a call like `fn(` or an assignment is treated as code; a lowercase "key:" directly before a
 * tag is treated as an object key. Use it from your own test, e.g.
 * `expect(findHardcodedStrings(['src/features/home'])).toEqual([])`
 * (see noHardcodedStrings.home.test.ts).
 */
export function findHardcodedStrings(dirs: string[], allow: (string | RegExp)[] = []): string[] {
  const allowed = ['Rumbo', /^https?:\/\//, ...allow]
  const isAllowed = (text: string) =>
    allowed.some((a) => (typeof a === 'string' ? a === text.trim() : a.test(text.trim())))
  const out: string[] = []
  for (const dir of dirs) {
    for (const file of sourceFiles(dir)) {
      const source = readFileSync(file, 'utf8')
      for (const { line, text } of scan(source)) {
        if (!isAllowed(text)) out.push(`${file}:${line}: ${text.trim()}`)
      }
    }
  }
  return out
}

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path))
    else if (name.endsWith('.tsx') && !name.endsWith('.test.tsx')) files.push(path)
  }
  return files
}

const LETTERS = /\p{L}{3,}/u
const ATTR = /\b(?:aria-label|aria-description|title|placeholder|alt)=(?:"([^"]*)"|\{\s*(?:'([^']*)'|"([^"]*)")\s*\})/g

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

/** Replace comments and string/template literal contents with spaces (newlines kept). */
function blank(source: string): string {
  return source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[\s\S])*`/g,
    (m) => m.replace(/[^\n]/g, ' '),
  )
}

function scan(source: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = []
  for (const m of source.matchAll(ATTR)) {
    const value = m[1] ?? m[2] ?? m[3] ?? ''
    if (LETTERS.test(value)) found.push({ line: lineOf(source, m.index), text: value })
  }
  // Attribute strings were just checked; blank() hides them (and any ">" inside) from the text scan.
  // JSX text sits between a ">" or "}" and the next "<" or "{". Runs that look like code are skipped.
  const code = blank(source)
  const opens = matchingOpeners(code)
  for (const m of code.matchAll(/([>}])([^<>{}]+)(?=([<{]))/g)) {
    const before = code[m.index - 1]
    if (m[1] === '>' && (before === '=' || before === '-')) continue // arrow functions
    if (m[1] === '}' && !closesJsxExpression(code, opens.get(m.index) ?? -1)) continue
    const text = m[2]
    if (!LETTERS.test(text) || looksLikeCode(text, m[3])) continue
    found.push({ line: lineOf(code, m.index + 1 + (text.length - text.trimStart().length)), text })
  }
  return found
}

const KEYWORD_START = /^(?:return|const|let|var|if|else|function|import|export|type|interface|case|default|await|async|new|throw|as|satisfies)\b/
const CODE_MARKERS = /=>|;|&&|[\w$]\(|\s[?:]\s|\n\s*(?:const|let|var|return|if|else|function)\b|\|\||\?\?|\w\s*=|==/

/** Text run between two JSX-ish delimiters that is really code (after a generic, "/>", "}" ...). */
function looksLikeCode(text: string, next: string): boolean {
  const trimmed = text.trim()
  if (/^[([]/.test(text)) return true // call right after a generic: useState<Foo>(null)
  if (/^[,;:)\]=.|&?]/.test(trimmed)) return true // continues an expression or object literal
  if (KEYWORD_START.test(trimmed)) return true
  if (CODE_MARKERS.test(text)) return true
  if (next === '<' && /^[a-z][\w$]*:$/.test(trimmed)) return true // object key before a JSX value
  return false
}

/** Index of the "{" matching each "}" (code is blanked, so braces in strings do not count). */
function matchingOpeners(code: string): Map<number, number> {
  const stack: number[] = []
  const map = new Map<number, number>()
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') stack.push(i)
    else if (code[i] === '}') {
      const open = stack.pop()
      if (open !== undefined) map.set(i, open)
    }
  }
  return map
}

/** A "{...}" is a JSX child container when it follows a tag end ">" (not "=>") or another "}". */
function closesJsxExpression(code: string, open: number): boolean {
  if (open < 0) return false
  let i = open - 1
  while (i >= 0 && /\s/.test(code[i])) i--
  if (code[i] === '}') return true
  return code[i] === '>' && code[i - 1] !== '=' && code[i - 1] !== '-'
}
