import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * Shared check for "no hard-coded user-visible strings" in the translated folders.
 *
 * `findHardcodedStrings(dirs, allow?)` walks the given directories or single .ts/.tsx files (paths relative to `frontend/`,
 * e.g. 'src/features/home'), reads every non-test .ts and .tsx file and returns one `file:line: text` entry
 * per finding; a test asserts the result is `[]`. It flags
 *   (a) JSX text nodes with 3+ consecutive letters (single- and multi-line), and
 *   (b) aria-label | aria-description | title | placeholder | alt attributes holding a string
 *       literal with letters (`="..."`, `={'...'}`, `={"..."}`).
 * Comments, string and template literals are blanked before the JSX text scan; class names, test
 * ids, imports and identifiers are never looked at. `allow` entries (string = exact match after
 * trim, RegExp = test) skip a finding; the brand "Rumbo" and URL-looking values are always allowed.
 * Also flagged: string props label|text|message|hint|description|caption|tooltip|heading (same forms as above);
 * English copy in the literals of a JSX child ternary or fallback ({a ? 'Yes' : 'No'}, {x ?? 'None'}); and, in
 * .ts and .tsx files, literals handed to user-facing sinks: the fallback of apiErrorFromResponse, new Error('...'),
 * and label|title|message|hint|text|description|placeholder|heading|subtitle|caption|tooltip|error: '...' values.
 * Ternary and sink literals only count when they read as copy (capitalised word or two words with a space), so
 * i18n keys, class names and ids pass; calls like t(a ? 'x.y' : 'x.z') and attribute expressions are skipped.
 * testUtil.ts and test seed helpers (testSeed.ts, *TestSeed.ts) and INTERNAL_ERRORS (invariant messages never rendered)
 * are skipped.
 * Also flagged: the static parts of a template literal handed to those sinks (new Error(`Failed ${x}`), reported with `{}` for
 * each hole), `cond && 'Text'` in JSX children, and ternary literals in a callback body inside a JSX child
 * ({list.map((x) => x.ok ? 'Good thing' : 'Bad')}); a plain call argument (fmt(a ? 'x y' : 'z')) stays skipped.
 * A literal after `||` or `??` inside a sink value (`message: a ?? (b || 'Request failed')`) is flagged too.
 * Known limits: template literals outside those sinks (and in JSX children), literals in a block-bodied callback,
 * lowercase single words and words under 3 letters ("OK") are not detected; text that starts with a code-looking token (return, const, ",", ")", "=") or contains
 * `=>`, `;`, `&&`, `||`, a call like `fn(` or an assignment is treated as code; a lowercase "key:" directly before a
 * tag is treated as an object key. Use it from your own test, e.g.
 * `expect(findHardcodedStrings(['src/features/home'])).toEqual([])`
 * (see noHardcodedStrings.home.test.ts).
 */
export function findHardcodedStrings(dirs: string[], allow: (string | RegExp)[] = []): string[] {
  const allowed = ['Rumbo', /^https?:\/\//, ...INTERNAL_ERRORS, ...allow]
  const isAllowed = (text: string) =>
    allowed.some((a) => (typeof a === 'string' ? a === text.trim() : a.test(text.trim())))
  const out: string[] = []
  for (const dir of dirs) {
    for (const file of sourceFiles(dir)) {
      const source = readFileSync(file, 'utf8')
      const jsx = file.endsWith('.tsx') ? [...scan(source), ...scanTernaries(source)] : []
      for (const { line, text } of [...jsx, ...scanSinks(source)]) {
        if (!isAllowed(text)) out.push(`${file}:${line}: ${text.trim()}`)
      }
    }
  }
  return out
}

/**
 * Messages of thrown errors that are invariants or logs and never reach the UI (checked: no component renders
 * `error.message` for them). Anything user-visible goes through t() instead, so keep this list short.
 */
const INTERNAL_ERRORS = [
  "Map style has no tile URL",
  "Sync push failed",
  /^sync pull: /,
  // RangeError guards in trips/local.ts; the forms validate first
  "A multi-city trip needs at least one city.",
  "A lodging's days must be days of the trip.",
  "A lodging needs at least one day.",
]

const SKIPPED_FILE = /\.(?:test|d)\.tsx?$|^testUtil\.tsx?$|^(?:testSeed|\w+TestSeed)\.tsx?$/

function sourceFiles(dir: string): string[] {
  // A single file (src/shared/money.ts) is scanned as itself; a missing path still throws.
  if (statSync(dir).isFile()) return /\.tsx?$/.test(dir) && !SKIPPED_FILE.test(basename(dir)) ? [dir] : []
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path))
    else if (/\.tsx?$/.test(name) && !SKIPPED_FILE.test(name)) files.push(path)
  }
  return files
}

const LETTERS = /\p{L}{3,}/u
const COPY_ATTRS = 'aria-label|aria-description|title|placeholder|alt|label|text|message|hint|description|caption|tooltip|heading'
const ATTR = new RegExp(String.raw`\b(?:${COPY_ATTRS})=(?:"([^"]*)"|\{\s*(?:'([^']*)'|"([^"]*)")\s*\})`, 'g')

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

/** Replace comments only (strings stay, but are skipped so "//" inside a URL string is not a comment). */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[\s\S])*`/g, (m) =>
    m.startsWith('/') ? m.replace(/[^\n]/g, ' ') : m,
  )
}

/** Looks like English copy, not a key, class name or id: starts upper-case or has a space between words. */
const COPY = /^\p{Lu}\p{L}{2,}|\p{L}{2,} \p{L}{2,}/u

const STR = String.raw`(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)")`

/**
 * String literals in a JSX child expression after "?", ":", "??" or "||" ({a ? 'Yes' : 'No'}). Literals inside
 * attribute expressions of non-copy attributes (className={a ? 'x y' : 'z'}) or call arguments (t(a ? 'k.a' : 'k.b')) are skipped.
 */
function scanTernaries(source: string): { line: number; text: string }[] {
  const text = stripComments(source)
  const code = blank(source)
  const opens = matchingOpeners(code)
  const found: { line: number; text: string }[] = []
  for (const m of text.matchAll(new RegExp(String.raw`(?:\?\?|\|\||&&|[?:])\s*${STR}`, 'g'))) {
    const value = m[1] ?? m[2] ?? ''
    if (!COPY.test(value)) continue
    const open = enclosingBrace(m.index, opens)
    if (open < 0) continue
    const call = openCall(code, open, m.index)
    if (call >= 0 && !arrowBodyOpen(code, call, m.index)) continue // plain call argument; a callback body still counts
    if (!closesJsxExpression(code, open) && !copyAttribute(code, open)) continue
    found.push({ line: lineOf(source, m.index), text: value })
  }
  return found
}

/** True when the "{" opens the value of a copy-bearing attribute (title={...}), not className or href. */
function copyAttribute(code: string, open: number): boolean {
  return new RegExp(String.raw`(?:^|\s)(?:${COPY_ATTRS})=$`).test(code.slice(Math.max(0, open - 30), open))
}

/** Innermost "{" that contains `pos`. */
function enclosingBrace(pos: number, opens: Map<number, number>): number {
  let best = -1
  for (const [close, open] of opens) if (open < pos && close > pos && open > best) best = open
  return best
}

/** True when an arrow between the call "(" and `pos` is still open at `pos`, so the literal sits in its body. */
function arrowBodyOpen(code: string, call: number, pos: number): boolean {
  let depth = 0
  for (let i = call + 1; i < pos; i++) {
    const c = code[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === '=' && code[i + 1] === '>' && depth === 0) return true
  }
  return false
}

/** "(" right after an identifier, ")" or "]" opens a call; after "=>", an operator or "(" it only groups. */
function isCallParen(code: string, index: number): boolean {
  let i = index - 1
  while (i >= 0 && /\s/.test(code[i])) i--
  return i >= 0 && /[\w$)\]]/.test(code[i])
}

/** Index of the innermost unmatched call "(" between the brace and `pos` (the literal is inside that call), else -1. */
function openCall(code: string, open: number, pos: number): number {
  let depth = 0
  for (let i = pos - 1; i > open; i--) {
    if (code[i] === ')') depth++
    else if (code[i] === '(') {
      if (depth > 0) depth--
      else if (isCallParen(code, i)) return i // grouping parens "=> (a ? 'x' : 'y')" are looked through
    }
  }
  return -1
}

const TEMPLATE = String.raw`\`((?:[^\`\\]|\\[\s\S])*)\``
const STR_OR_TEMPLATE = String.raw`(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|${TEMPLATE})`

const SINK_KEYS = 'label|title|message|hint|text|description|placeholder|heading|subtitle|caption|tooltip|error'
const SINKS: RegExp[] = [
  // apiErrorFromResponse(response, path, 'fallback shown to the user')
  new RegExp(String.raw`\bapiErrorFromResponse\(\s*[^,()]+,\s*[^,()]+,\s*${STR_OR_TEMPLATE}`, 'g'),
  // new Error('message') shown to the user
  new RegExp(String.raw`\bnew \w*Error\(\s*${STR_OR_TEMPLATE}`, 'g'),
  // { label: 'Copy', title: 'Copy' } object values
  new RegExp(String.raw`\b(?:${SINK_KEYS}):\s*${STR_OR_TEMPLATE}`, 'g'),
]

/** String literals handed to user-facing sinks in .ts/.tsx code (error fallbacks, thrown messages, label/text values). */
function scanSinks(source: string): { line: number; text: string }[] {
  const text = stripComments(source)
  const found: { line: number; text: string }[] = []
  for (const re of SINKS) {
    for (const m of text.matchAll(re)) {
      const value = m[1] ?? m[2] ?? (m[3] ?? '').replace(/\$\{[^}]*\}/g, '{}')
      if (COPY.test(value)) found.push({ line: lineOf(source, m.index), text: value })
    }
  }
  found.push(...scanFallbacks(text))
  return found
}

/** Where the value expression of a sink starts: after "key:", "new Error(" or the path argument of apiErrorFromResponse. */
const SINK_VALUE_STARTS = [
  new RegExp(String.raw`\b(?:${SINK_KEYS}):\s*`, 'g'),
  /\bnew \w*Error\(\s*/g,
  /\bapiErrorFromResponse\(\s*[^,()]+,\s*[^,()]+,\s*/g,
]
const FALLBACK = new RegExp(String.raw`(?:\|\||\?\?)\s*${STR}`, 'g')

/** Literals after "||" or "??" inside a sink value (message: x ?? (y || 'Request failed')). */
function scanFallbacks(text: string): { line: number; text: string }[] {
  const code = blank(text)
  const found: { line: number; text: string }[] = []
  for (const re of SINK_VALUE_STARTS) {
    for (const m of code.matchAll(re)) {
      const start = m.index + m[0].length
      let depth = 0
      let end = start
      for (; end < code.length; end++) {
        const c = code[end]
        if (c === '(' || c === '[' || c === '{') depth++
        else if (c === ')' || c === ']' || c === '}') {
          if (depth === 0) break
          depth--
        } else if ((c === ',' || c === ';' || c === '\n') && depth === 0) break
      }
      for (const f of text.slice(start, end).matchAll(FALLBACK)) {
        const value = f[1] ?? f[2] ?? ''
        if (COPY.test(value)) found.push({ line: lineOf(text, start + f.index), text: value })
      }
    }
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
